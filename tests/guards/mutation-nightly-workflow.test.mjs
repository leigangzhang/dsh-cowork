import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Guards for the two-machine mutation nightly workflow and the heavy-nightly
 * schedule. The workflow runs repository code on the maintainer's two machines,
 * so its trigger set, job placement, permissions, script-only YAML, summaries,
 * and the single writer of the baseline branch are security and correctness
 * contracts, not style. Behavior of each script command lives in
 * mutation-nightly-script.test.mjs and nightly-common.test.mjs.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (rel) => readFileSync(resolve(root, rel), 'utf8')
const workflow = read('.github/workflows/mutation-nightly.yml')
const script = read('scripts/ci/mutation-nightly.mjs')
const STEP_PREFIX = /^(?:Checkout |Prepare |Set up |Install |Download |Run .+ lane$|Upload |Require )/u

/** The lines of one top-level job block. */
function jobBlock(source, job) {
  const lines = source.split('\n')
  const start = lines.findIndex((line) => line === `  ${job}:`)
  assert.notEqual(start, -1, `workflow has no ${job} job`)
  const end = lines.findIndex((line, index) => index > start && /^ {2}[a-z-]+:$/u.test(line))
  return lines.slice(start, end === -1 ? lines.length : end).join('\n')
}

/** One named step block, or the empty string when absent. */
function stepBlock(source, name) {
  const lines = source.split('\n')
  const start = lines.findIndex((line) => line === `      - name: ${name}`)
  if (start === -1) return ''
  const end = lines.findIndex((line, index) => index > start && line.startsWith('      - name:'))
  return lines.slice(start, end === -1 ? undefined : end).join('\n')
}

/** The run scalar of one step: a single line or a literal block. */
function stepRun(step) {
  const lines = step.split('\n')
  const single = lines.find((line) => /^        run: (?!\|$)/.test(line))
  if (single !== undefined) return single.replace(/^        run: /u, '')
  const at = lines.findIndex((line) => line === '        run: |')
  if (at === -1) return ''
  const body = []
  for (let index = at + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line === '') continue
    if (!line.startsWith('          ')) break
    body.push(line.slice(10))
  }
  return body.join('\n')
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

/** Comments attached directly above one top-level job key. */
function jobComments(source, jobId) {
  const lines = source.split('\n')
  const at = lines.findIndex((line) => line === `  ${jobId}:`)
  assert.notEqual(at, -1, `workflow has no ${jobId} job`)
  const comments = []
  for (let index = at - 1; index >= 0 && lines[index].trimStart().startsWith('#'); index -= 1) comments.unshift(lines[index].trim())
  return comments.join('\n')
}

/** Parse one UTC cron `M H * * *` into minutes after midnight. */
function cronMinutes(expression) {
  const match = /^(\d{1,2}) (\d{1,2}) \* \* \*$/u.exec(expression.trim())
  assert.notEqual(match, null, `not a daily UTC cron: ${expression}`)
  return Number(match[2]) * 60 + Number(match[1])
}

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

test('the nightly files state purpose, triggers, variables, secrets, and each job responsibility', () => {
  function assertComments(source) {
    assert.match(source, /^# Two-machine nightly mutation sweep/mu)
    assert.match(source, /^# Triggers: schedule/mu)
    assert.match(source, /^# Variables: HEAVY_REPO_PATH/mu)
    assert.match(source, /^# Secret: github\.token/mu)
    assert.match(jobComments(source, 'plan'), /Prepares the run worktree.*local checkout/su)
    assert.match(jobComments(source, 'shards'), /cold matrix slice/u)
    assert.match(jobComments(source, 'collect'), /Always collects and reports/u)
  }
  assertComments(workflow)
  assert.throws(() => assertComments(workflow.replace('# Triggers: schedule', '# When')), /Triggers/u)
  assert.throws(
    () => assertComments(workflow.replace('  # Runs one cold matrix slice per job on whichever mutation runner is free;\n', '')),
    /cold matrix slice/u,
    'a missing job comment must turn the guard red',
  )
})

test('permissions start at contents: read and only collect adds write scopes; if uses explicit ==', () => {
  function assertPermissions(source) {
    assert.match(source, /^permissions:\n  contents: read\n\nconcurrency:/m)
    const top = /^permissions:\n(?:  .*\n)+/m.exec(source)?.[0] ?? ''
    assert.equal(top, 'permissions:\n  contents: read\n')
    const collect = jobBlock(source, 'collect')
    assert.match(collect, /^    permissions:\n      contents: write\n      issues: write$/m)
    for (const job of ['plan', 'shards']) assert.doesNotMatch(jobBlock(source, job), /^    permissions:/m)
    assert.equal((source.match(/^      contents: write$/gmu) ?? []).length, 1, 'only collect may write contents')
    assert.doesNotMatch(source, /write-all/)
  }
  assertPermissions(workflow)
  assert.throws(
    () => assertPermissions(workflow.replace('permissions:\n  contents: read\n', 'permissions:\n  contents: read\n  issues: write\n')),
    /issues:|write/u,
    'moving issues: write to the workflow must turn the guard red',
  )
  assert.throws(
    () => assertPermissions(workflow.replace('    permissions:\n      contents: write\n      issues: write', '    permissions:\n      contents: read\n      issues: write')),
    /contents: write/u,
    'dropping contents: write from collect must turn the guard red',
  )
  function assertIfConditions(source) {
    for (const line of source.split('\n')) {
      if (!/^\s+if:/.test(line)) continue
      assert.doesNotMatch(line, /!=/u, `if condition must use explicit ==: ${line.trim()}`)
      assert.doesNotMatch(line, /\b(?:success|failure)\(\)/u, `if condition must compare explicit values: ${line.trim()}`)
    }
  }
  assertIfConditions(workflow)
  assert.throws(
    () => assertIfConditions(workflow.replace("if: steps.run.outcome == 'failure'", "if: steps.run.outcome != 'success'")),
    /explicit ==/u,
    'switching an if to != must turn the guard red',
  )
})

test('plan and collect stay on mac-mini and the shards fan out on both machines', () => {
  function assertPlacement(source) {
    const plan = jobBlock(source, 'plan')
    assert.match(plan, /^    name: Plan the mutation shards$/m)
    assert.match(plan, /runs-on: \[self-hosted, mutation, heavy\]/u)
    assert.match(plan, /^      deadline: \$\{\{ steps\.deadline\.outputs\.deadline \}\}$/m)
    assert.match(plan, /^      peer_plan: \$\{\{ steps\.deliver\.outcome \}\}$/m)
    assert.match(plan, /^      shards_runs_on: \$\{\{ steps\.summarize\.outputs\.shards_runs_on \}\}$/m)
    assert.match(plan, /^        run: node scripts\/ci\/mutation-nightly\.mjs resolve-deadline$/m, 'the deadline logic lives in the script')
    const shards = jobBlock(source, 'shards')
    assert.match(shards, /^    name: Run mutation shard \$\{\{ matrix\.shard \}\} of 6$/m)
    assert.match(shards, /^    runs-on: \$\{\{ fromJSON\(needs\.plan\.outputs\.shards_runs_on\) \}\}$/m)
    assert.match(shards, /^    needs: plan$/m)
    assert.match(shards, /^      max-parallel: 2$/m)
    const collect = jobBlock(source, 'collect')
    assert.match(collect, /^    name: Collect and publish the mutation results$/m)
    assert.match(collect, /runs-on: \[self-hosted, mutation, heavy\]/u)
    assert.match(collect, /^    if: always\(\)$/m)
    assert.match(collect, /^    needs: \[plan, shards\]$/m)
  }
  assertPlacement(workflow)
  assert.throws(
    () => assertPlacement(workflow.replace('    name: Plan the mutation shards', '    name: Plan the mutation shards now')),
    /name: Plan the mutation shards/u,
  )
  assert.throws(
    () => assertPlacement(workflow.replace('runs-on: ${{ fromJSON(needs.plan.outputs.shards_runs_on) }}', 'runs-on: [self-hosted, mutation]')),
    /fromJSON|shards_runs_on/u,
    'a static two-machine runs-on must turn the guard red',
  )
  assert.throws(
    () => assertPlacement(workflow.replace('    if: always()\n    runs-on: [self-hosted, mutation, heavy]', '    if: success()\n    runs-on: [self-hosted, mutation, heavy]')),
    /if: always/u,
  )
})

test('the matrix splits the sweep into six slices and the shard command stays cold and pinned', () => {
  function assertMatrix(source, scriptSource) {
    const shards = jobBlock(source, 'shards')
    const matrix = /matrix:\n\s+shard: \[([^\]]+)\]/u.exec(shards)
    assert.notEqual(matrix, null, 'the shards job declares a shard matrix')
    assert.deepEqual(matrix[1].split(',').map((value) => value.trim()), ['1', '2', '3', '4', '5', '6'])
    const run = stepBlock(shards, 'Run mutation lane')
    assert.match(run, /^        id: run$/m)
    assert.match(run, /^        continue-on-error: true$/m)
    assert.match(run, /^          GIT_CONFIG_GLOBAL: \/dev\/null$/m, 'baseline tests must not inherit the runner user global git hooks or signing config')
    assert.match(run, /^          PLAN_DELIVERY: \$\{\{ needs\.plan\.outputs\.peer_plan \}\}$/m)
    assert.match(run, /^          RUNNER_NAME: \$\{\{ runner\.name \}\}$/m)
    assert.match(run, /^        run: node scripts\/ci\/mutation-nightly\.mjs shard --shard "\$\{\{ matrix\.shard \}\}" --plan-delivery "\$PLAN_DELIVERY" --deadline "\$\{\{ needs\.plan\.outputs\.deadline \}\}"$/m)
    const require = stepBlock(shards, 'Require shard ledger')
    assert.match(require, /^        id: require$/m)
    assert.match(require, /^        if: steps\.run\.outcome == 'failure'$/m)
    assert.match(require, /^          SHARD_OUTCOME: \$\{\{ steps\.run\.outputs\.exit_code \}\}$/m.test(require) ? /a^/u : /SHARD_OUTCOME:/m)
    assert.match(require, /^        run: node scripts\/ci\/mutation-nightly\.mjs require-shard$/m)
    assert.ok(scriptSource.includes('--no-cache-read'), 'the shard run must ignore the result cache')
    assert.ok(scriptSource.includes('--deadline-at'), 'the shard run must carry the night deadline')
    assert.ok(scriptSource.includes("FAIL_LINE_PREFIX = 'FAIL test:mutation'"), 'a failed shard must record the FAIL test:mutation line')
  }
  assertMatrix(workflow, script)
  assert.throws(
    () => assertMatrix(workflow.replace("if: steps.run.outcome == 'failure'", "if: steps.run.outcome == 'success'"), script),
    /steps\.run\.outcome/u,
    'a crashed shard that no longer fails the job must turn the guard red',
  )
  assert.throws(
    () => assertMatrix(workflow, script.replaceAll("'--no-cache-read',\n", '')),
    /--no-cache-read|result cache/u,
    'reading the result cache in a nightly shard must turn the guard red',
  )
  assert.throws(
    () => assertMatrix(workflow.replace('          GIT_CONFIG_GLOBAL: /dev/null\n', ''), script),
    /GIT_CONFIG_GLOBAL|baseline tests|git config isolation/u,
    'dropping git config isolation must turn the guard red',
  )
})

test('the run worktree is staged from the local checkout over the LAN, never fetched from GitHub', () => {
  function assertLocalSource(source, scriptSource) {
    assert.ok(source.includes('  LOCAL_REPO: ${{ inputs.repo_path || vars.HEAVY_REPO_PATH }}'), 'the checkout defaults to the HEAVY_REPO_PATH variable')
    assert.ok(source.includes('        description: Local checkout on mac-mini that owns the run commit (defaults to vars.HEAVY_REPO_PATH)'), 'the dispatch input documents the variable default')
    assert.ok(source.includes("        default: ''\n"), 'the dispatch input default is empty so the variable applies')
    assert.ok(!source.includes('/Users/ray/Workspace/dsh-cowork'), 'the workflow must not hardcode the local checkout path')
    assert.ok(!/git clone [^\n]*github\.com/u.test(source), 'no workflow step clones the repository from GitHub')
    assert.ok(!source.includes('git clone'), 'workflow YAML keeps git clone out of inline shell')
    assert.match(stepBlock(jobBlock(source, 'plan'), 'Prepare run worktree'), /run: node scripts\/ci\/mutation-nightly\.mjs stage-worktree/)
    for (const role of ['plan', 'shards', 'collect']) {
      const copy = stepBlock(jobBlock(source, role), 'Checkout staged worktree')
      assert.match(copy, new RegExp(`run: node scripts/ci/mutation-nightly\\.mjs copy-worktree --role ${role}`))
      assert.match(copy, /^        id: copy$/m)
    }
    assert.ok(scriptSource.includes("'clone', '--no-hardlinks', '--quiet'"), 'the stage is a local clone')
    assert.ok(scriptSource.includes('LOCAL_REPO is empty; set the HEAVY_REPO_PATH repository variable or pass repo_path'), 'an empty LOCAL_REPO must fail before touching git')
    assert.ok(scriptSource.includes('cat-file'), 'the fetch is skipped when the commit is already local')
    assert.ok(scriptSource.includes('the run worktree did not reach this machine'), 'shards name a missing stage')
    assert.ok(scriptSource.includes('the run worktree is missing on this machine'), 'collect names a missing stage')
  }
  assertLocalSource(workflow, script)
  assert.throws(
    () => assertLocalSource(workflow.replace('LOCAL_REPO: ${{ inputs.repo_path || vars.HEAVY_REPO_PATH }}', "LOCAL_REPO: ${{ inputs.repo_path || '/Users/ray/Workspace/dsh-cowork' }}"), script),
    /hardcoded|HEAVY_REPO_PATH/u,
    'a literal checkout path must turn the guard red',
  )
  assert.throws(
    () => assertLocalSource(workflow, script.replace("LOCAL_REPO is empty; set the HEAVY_REPO_PATH repository variable or pass repo_path", 'LOCAL_REPO missing')),
    /empty LOCAL_REPO|LOCAL_REPO is empty|empty-path/u,
    'dropping the empty-path guard must turn the guard red',
  )
})

test('the peer staging and plan delivery steps report outcomes and verify the copy', () => {
  function assertPeer(source, scriptSource) {
    const plan = jobBlock(source, 'plan')
    assert.match(stepBlock(plan, 'Prepare peer worktree'), /^        id: peer\n        continue-on-error: true$/m)
    assert.match(stepBlock(plan, 'Prepare peer worktree'), /run: node scripts\/ci\/mutation-nightly\.mjs stage-peer/)
    assert.match(stepBlock(plan, 'Prepare peer plan'), /^        id: deliver\n        continue-on-error: true$/m)
    assert.match(stepBlock(plan, 'Prepare peer plan'), /run: node scripts\/ci\/mutation-nightly\.mjs deliver-plan/)
    const summary = stepBlock(plan, 'Prepare job summary')
    assert.match(summary, /^          PEER_OUTCOME: \$\{\{ steps\.peer\.outcome \}\}$/m)
    assert.match(summary, /^          SYNC_OUTCOME: \$\{\{ steps\.sync\.outcome \}\}$/m)
    assert.match(summary, /^          DELIVER_OUTCOME: \$\{\{ steps\.deliver\.outcome \}\}$/m)
    assert.ok(!plan.includes('steps.stage.conclusion'), 'the summary reports the peer staging outcome, not the local stage')
    assert.ok(scriptSource.includes('mtime +30'), 'the peer keeps the same 30-day retention window')
    assert.ok(scriptSource.includes('the peer plan hash does not match'), 'the delivery verifies the remote copy hash')
    assert.ok(scriptSource.includes('the peer is not ready for shards'), 'an unready peer falls back to mac-mini')
    assert.ok(scriptSource.includes('["self-hosted","mutation"]'), 'a ready peer keeps both machines')
    assert.ok(scriptSource.includes('["self-hosted","mutation","heavy"]'), 'an unready peer keeps every shard on mac-mini')
  }
  assertPeer(workflow, script)
  assert.throws(
    () => assertPeer(workflow.replace('        id: peer\n        continue-on-error: true', '        id: peer')),
    /peer/u,
  )
  assert.throws(
    () => assertPeer(workflow, script.replace('the peer plan hash does not match', 'hash ignored')),
    /peer plan hash|peer hash check|remote copy hash/u,
    'dropping the peer hash check must turn the guard red',
  )
  assert.throws(
    () => assertPeer(workflow.replace('          PEER_OUTCOME: ${{ steps.peer.outcome }}\n', '')),
    /PEER_OUTCOME/u,
  )
})

test('collect gates floors, drift, and publish on a successful merge and reports every failure', () => {
  function assertCollect(source, scriptSource) {
    const collect = jobBlock(source, 'collect')
    const names = stepNames(collect)
    assertOrder(names, [
      'Download shard ledgers',
      'Prepare shard status',
      'Prepare merged ledger',
      'Require mutation floors',
      'Require cache match',
      'Upload mutation baseline',
      'Prepare job summary',
      'Prepare nightly issue',
      'Require nightly success',
    ])
    const download = stepBlock(collect, 'Download shard ledgers')
    assert.match(download, /^        id: collect$/m)
    assert.match(download, /^          RUN_DIR: \$\{\{ steps\.paths\.outputs\.run_dir \}\}$/m)
    assert.match(download, /run: node scripts\/ci\/mutation-nightly\.mjs collect-ledgers/)
    const report = stepBlock(collect, 'Prepare shard status')
    assert.match(report, /node scripts\/evidence\/mutation-cache\.mjs report --run-dir "\$\{\{ steps\.paths\.outputs\.run_dir \}\}" --shards "\$SHARDS" --brief/)
    const merge = stepBlock(collect, 'Prepare merged ledger')
    assert.match(merge, /^        id: merge$/m)
    assert.match(merge, /^        continue-on-error: true$/m)
    assert.match(merge, /run: node scripts\/ci\/mutation-nightly\.mjs merge/)
    for (const [step, id, command] of [
      ['Require mutation floors', 'floors', 'floors'],
      ['Require cache match', 'drift', 'drift'],
      ['Upload mutation baseline', 'publish', 'publish'],
    ]) {
      const block = stepBlock(collect, step)
      assert.match(block, new RegExp(`^        id: ${id}$`, 'm'))
      assert.match(block, /^        if: steps\.merge\.outputs\.exit_code == '0'$/m)
      assert.match(block, /^        continue-on-error: true$/m)
      assert.match(block, new RegExp(`run: node scripts/ci/mutation-nightly\\.mjs ${command}$`, 'm'))
    }
    const publish = stepBlock(collect, 'Upload mutation baseline')
    assert.match(publish, /^          GH_TOKEN: \$\{\{ github\.token \}\}$/m)
    assert.match(publish, /^          GITHUB_TOKEN: \$\{\{ github\.token \}\}$/m)
    const summary = stepBlock(collect, 'Prepare job summary')
    assert.match(summary, /^        id: summary$/m)
    assert.match(summary, /^        if: always\(\)$/m)
    for (const env of ['RUN_DIR', 'MERGE_EXIT', 'SYNC_OUTCOME', 'FLOORS_OUTCOME', 'DRIFT_OUTCOME', 'PUBLISH_OUTCOME', 'SHARD_RESULT', 'PLAN_RESULT', 'PLAN_PEER', 'RUN_URL']) {
      assert.match(summary, new RegExp(`^          ${env}:`, 'm'), `plan summary env ${env}`)
    }
    assert.ok(summary.includes('node "$script" compose-summary'), 'the summary runs the mutation helper')
    const issue = stepBlock(collect, 'Prepare nightly issue')
    assert.match(issue, /^        id: issue$/m)
    assert.match(issue, /^        if: always\(\)$/m)
    assert.match(issue, /^          GH_TOKEN: \$\{\{ github\.token \}\}$/m)
    assert.match(issue, /^          GH_REPO: \$\{\{ github\.repository \}\}$/m)
    assert.ok(issue.includes('node "$script" issue'), 'the issue lifecycle runs the mutation helper')
    const fail = stepBlock(collect, 'Require nightly success')
    assert.match(fail, /^        id: fail$/m)
    assert.match(fail, /^        if: always\(\)$/m)
    assert.ok(fail.includes('node "$script" require-green'), 'the final gate tests the failure marker')
    assert.ok(collect.indexOf('- name: Upload mutation baseline') < collect.indexOf('- name: Prepare nightly issue'), 'the issue body is composed before the run fails')
    assert.ok(collect.indexOf('- name: Prepare job summary') < collect.indexOf('- name: Prepare nightly issue'), 'the summary file is written before the issue step reads it')
    assert.ok(scriptSource.includes("'nightly-failures.txt'"), 'failures are written to the marker consumed by issue and final gate')
    assert.ok(scriptSource.includes('publishBaseline'), 'the collect publish command calls the publisher')
    assert.ok(scriptSource.includes('::warning::could not read the peer drop'), 'a missing peer drop degrades with a warning')
  }
  assertCollect(workflow, script)
  assert.throws(
    () => assertCollect(workflow.replace("        if: steps.merge.outputs.exit_code == '0'\n", '', 1), script),
    /steps\.merge\.outputs\.exit_code|Require mutation floors|Require cache match|Upload mutation baseline|merge gate/u,
    'dropping the merge gate must turn the guard red',
  )
  const issue = stepBlock(workflow, 'Prepare nightly issue')
  assert.throws(
    () => assertCollect(workflow.replace(issue, issue.replace('        if: always()\n', '        if: success()\n')), script),
    /if: always|always/u,
    'an issue step that skips on failure must turn the guard red',
  )
  assert.throws(
    () => assertCollect(workflow.replace('--shards "$SHARDS" --brief', '--shards "$SHARDS"'), script),
    /--brief/u,
    'printing the full shard table to the log must turn the guard red',
  )
})

test('all nightly YAML keeps only script calls, moves hand-written summaries out, and pins step names', () => {
  function assertScriptCalls(source, scriptSource) {
    for (const name of stepNames(source)) {
      const run = stepRun(stepBlock(source, name))
      assert.notEqual(run, '', `${name} has no run command`)
      const lines = run.split('\n')
      assert.ok(lines.length <= 3, `${name} has more than a script call: ${run}`)
      assert.doesNotMatch(run, /set -euo pipefail|\bif \[|\bfor |\bwhile |node --input-type=module|::error::|GITHUB_STEP_SUMMARY|>>/u, `${name} inlines shell logic`)
      if (lines.length > 1) {
        assert.equal(lines[0], 'script=scripts/ci/mutation-nightly.mjs', `${name} must use the bootstrap helper fallback`)
        assert.equal(lines[1], 'test -f "$script" || script="$LOCAL_REPO/scripts/ci/mutation-nightly.mjs"')
        assert.match(lines[2], /^node "\$script" /u)
      }
    }
    assert.doesNotMatch(source, /GITHUB_STEP_SUMMARY/u, 'the workflow must not write a summary directly')
    assert.ok(!scriptSource.includes('GITHUB_STEP_SUMMARY'), 'the mutation helper renders summaries only through job-summary.mjs')
    for (const renderer of ['renderMutationPlanSummary', 'renderMutationShardSummary', 'renderMutationCollectSummary']) {
      assert.ok(scriptSource.includes(renderer), `the mutation helper uses ${renderer}`)
    }
    assert.ok(scriptSource.includes('writeJobSummary('), 'the mutation helper uses the shared writer')
    const summaries = [
      ['plan', 'summarize-plan'],
      ['shards', 'write-shard-summary'],
      ['collect', 'compose-summary'],
    ]
    for (const [job, command] of summaries) {
      const summary = stepBlock(jobBlock(source, job), 'Prepare job summary')
      assert.match(summary, /^        if: always\(\)$/m)
      assert.ok(summary.includes(command), `${job} summary must call ${command}`)
    }
    assert.match(stepBlock(jobBlock(source, 'plan'), 'Prepare job summary'), /^          STEP_OUTCOMES: \$\{\{ toJSON\(steps\) \}\}$/m)
    assert.match(stepBlock(jobBlock(source, 'shards'), 'Prepare job summary'), /^          STEP_OUTCOMES: \$\{\{ toJSON\(steps\) \}\}$/m)
  }
  assertScriptCalls(workflow, script)
  const stage = stepBlock(workflow, 'Prepare run worktree')
  assert.throws(
    () => assertScriptCalls(workflow.replace(stage, stage.replace('run: node scripts/ci/mutation-nightly.mjs stage-worktree', 'run: |\n          set -euo pipefail\n          echo staging')), script),
    /inlines shell logic|more than a script call|stage-worktree/u,
    'inline shell must turn the guard red',
  )
  assert.throws(
    () => assertScriptCalls(workflow, script.replaceAll('writeJobSummary(', 'fs.writeFileSync(')),
    /shared writer/u,
  )
  const collectSummary = stepBlock(jobBlock(workflow, 'collect'), 'Prepare job summary')
  assert.throws(
    () => assertScriptCalls(workflow.replace(collectSummary, collectSummary.replace('        if: always()\n', '        if: success()\n')), script),
    /if: always|always/u,
    'a summary that skips failed jobs must turn the guard red',
  )
  const expected = {
    plan: [
      'Prepare run paths',
      'Prepare run worktree',
      'Prepare peer worktree',
      'Checkout staged worktree',
      'Prepare Node version',
      'Prepare npm cache',
      'Install dependencies',
      'Prepare night deadline',
      'Prepare pre-run peer cache',
      'Prepare cache snapshot',
      'Prepare shard plan',
      'Prepare peer plan',
      'Prepare job summary',
    ],
    shards: [
      'Checkout staged worktree',
      'Prepare Node version',
      'Prepare npm cache',
      'Install dependencies',
      'Run mutation lane',
      'Require shard ledger',
      'Prepare job summary',
    ],
    collect: [
      'Checkout staged worktree',
      'Prepare Node version',
      'Prepare npm cache',
      'Install dependencies',
      'Prepare run paths',
      'Prepare post-run peer cache',
      'Download shard ledgers',
      'Prepare shard status',
      'Prepare merged ledger',
      'Require mutation floors',
      'Require cache match',
      'Upload mutation baseline',
      'Prepare job summary',
      'Prepare nightly issue',
      'Require nightly success',
    ],
  }
  function assertStepNames(source) {
    for (const [job, names] of Object.entries(expected)) {
      assert.deepEqual(stepNames(jobBlock(source, job)), names, `${job} step names`)
      for (const name of names) assert.match(name, STEP_PREFIX, `${job} step prefix: ${name}`)
    }
  }
  assertStepNames(workflow)
  const renamed = workflow.replace('      - name: Prepare run paths', '      - name: Resolve run paths')
  assert.throws(
    () => assertStepNames(renamed),
    /Prepare run paths|Resolve run paths|step names/u,
    'a step name outside the shared prefixes must turn the guard red',
  )
})

test('heavy-nightly no longer overlaps the local 02:00-06:00 mutation window', () => {
  const source = read('.github/workflows/heavy-nightly.yml')
  const cron = /- cron: '([^']+)'/u.exec(source)
  assert.notEqual(cron, null)
  const start = cronMinutes(cron[1])
  const timeout = Number(/timeout-minutes: (\d+)/u.exec(source)[1])
  const windowStart = 9 * 60
  const windowEnd = 14 * 60
  const end = start + timeout
  assert.ok(start >= windowEnd || end <= windowStart, `heavy-nightly ${cron[1]} (+${String(timeout)} min) overlaps the mutation window`)
  assert.notEqual(start, 10 * 60 + 5, 'the two nightlies must not start together')
  assert.ok(!source.split('on:')[0].includes('mutation-full'), 'the heavy nightly comment does not claim the mutation sweep')
  const heavyJob = jobBlock(source, 'heavy-nightly')
  assert.ok(!heavyJob.includes('test:mutation') && !heavyJob.includes('mutation-full'), 'the heavy nightly job runs no mutation gate')
})
