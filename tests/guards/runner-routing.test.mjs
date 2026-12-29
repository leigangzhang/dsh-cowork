import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { shardRunsOn } from '../../scripts/ci/mutation-nightly.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const workflows = ['ci.yml', 'heavy-nightly.yml', 'live.yml', 'mutation-nightly.yml', 'release.yml']

function readWorkflow(name) {
  return readFileSync(join(root, '.github/workflows', name), 'utf8')
}

/** Parse `jobs:` into name -> block lines without a YAML dependency. */
function jobsOf(source) {
  const lines = source.split('\n')
  const start = lines.findIndex((line) => /^jobs:$/u.test(line))
  if (start < 0) throw new Error('workflow has no jobs block')
  const jobs = new Map()
  let current = null
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (/^[^ #\t]/u.test(line)) break
    const header = /^  ([A-Za-z0-9_-]+):\s*$/u.exec(line)
    if (header !== null) {
      current = []
      jobs.set(header[1], current)
    } else if (current !== null) {
      current.push(line)
    }
  }
  return jobs
}

function flowList(value, context) {
  const trimmed = value.trim()
  const match = /^\[([^\]]+)\]$/u.exec(trimmed)
  if (match === null) throw new Error(`${context}: unsupported runs-on ${trimmed}`)
  return match[1].split(',').map((label) => label.trim().replace(/^['"]|['"]$/gu, ''))
}

function shardsFallbackOutputs(source) {
  return [...source.matchAll(/shards_runs_on=(\[[^\]]+\])/gu)].map((match) => flowList(match[1], 'fallback output'))
}

function stepRunBlock(jobLines, stepName) {
  const start = jobLines.findIndex((line) => line === `      - name: ${stepName}`)
  assert.notEqual(start, -1, `step ${stepName} must exist`)
  const runAt = jobLines.findIndex((line, index) => index > start && line === '        run: |')
  assert.notEqual(runAt, -1, `step ${stepName} must have a literal run block`)
  const body = []
  for (let index = runAt + 1; index < jobLines.length; index += 1) {
    const line = jobLines[index]
    if (!line.startsWith('          ')) break
    body.push(line.slice(10))
  }
  assert.ok(body.length > 0, `step ${stepName} run block must not be empty`)
  return body.join('\n')
}

function executePlanFallback(source) {
  const plan = jobsOf(source).get('plan')
  assert.notEqual(plan, undefined, 'mutation workflow must have a plan job')
  const script = stepRunBlock(plan, 'Prepare job summary')
  const directory = mkdtempSync(join(tmpdir(), 'cowork-mutation-fallback-'))
  const outputFile = join(directory, 'github-output')
  const summaryFile = join(directory, 'github-summary')
  writeFileSync(outputFile, '')
  writeFileSync(summaryFile, '')
  try {
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
      cwd: directory,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_OUTPUT: outputFile,
        GITHUB_STEP_SUMMARY: summaryFile,
        STEP_OUTCOMES: JSON.stringify({ bootstrap: { outcome: 'failure' } }),
        RUN_URL: 'https://example.invalid/run',
        JOB_STATUS: 'failure',
      },
      timeout: 15_000,
    })
    assert.equal(result.status, 0, `plan fallback failed: ${result.stderr}`)
    const outputs = Object.fromEntries(
      readFileSync(outputFile, 'utf8').split('\n').filter(Boolean).map((line) => {
        const separator = line.indexOf('=')
        assert.ok(separator > 0, `GITHUB_OUTPUT line must be key=value: ${line}`)
        return [line.slice(0, separator), line.slice(separator + 1)]
      }),
    )
    assert.match(readFileSync(summaryFile, 'utf8'), /❌ failed — the nightly helper script was not staged in the workspace/u)
    return outputs
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function assertPlanOutputWiring(source) {
  const plan = jobsOf(source).get('plan')
  const shards = jobsOf(source).get('shards')
  assert.notEqual(plan, undefined, 'mutation workflow must have a plan job')
  assert.notEqual(shards, undefined, 'mutation workflow must have a shards job')
  assert.ok(plan.includes('    outputs:'), 'plan job must declare outputs')
  assert.ok(plan.includes('      shards_runs_on: ${{ steps.summarize.outputs.shards_runs_on }}'), 'plan shards_runs_on must come from steps.summarize.outputs.shards_runs_on')
  assert.ok(plan.includes('        id: summarize'), 'summarize step must have id summarize')
  assert.ok(shards.includes('    needs: plan'), 'shards job must depend on plan')
  assert.ok(shards.includes('    runs-on: ${{ fromJSON(needs.plan.outputs.shards_runs_on) }}'), 'shards runs-on must consume needs.plan.outputs.shards_runs_on')
  const outputs = executePlanFallback(source)
  const fallback = shardRunsOn({ peerOutcome: 'failure', deliverOutcome: 'success' })
  assert.equal(outputs.shards_runs_on, fallback, 'plan fallback must write shards_runs_on to real GITHUB_OUTPUT')
}

/** All runner label sets a job can require, including dynamic shard output. */
function jobLabelSets(workflow, source) {
  const sets = []
  for (const [job, lines] of jobsOf(source)) {
    const runsOn = lines.map((line) => /^    runs-on:\s*(.+)$/u.exec(line)).filter(Boolean)
    if (runsOn.length !== 1) throw new Error(`${workflow} ${job}: expected one runs-on, found ${runsOn.length}`)
    const value = runsOn[0][1].replace(/\s+#.*$/u, '').trim()
    if (value.startsWith('[')) {
      sets.push({ workflow, job, labels: flowList(value, `${workflow} ${job}`) })
      continue
    }
    if (!value.includes('${{')) {
      sets.push({ workflow, job, labels: [value] })
      continue
    }
    if (!/fromJSON\(needs\.plan\.outputs\.shards_runs_on\)/u.test(value)) {
      throw new Error(`${workflow} ${job}: unsupported dynamic runs-on ${value}`)
    }
    const fallbacks = shardsFallbackOutputs(source)
    if (fallbacks.length === 0) throw new Error(`${workflow} ${job}: dynamic shards output has no fallback`)
    for (const labels of fallbacks) sets.push({ workflow, job, labels, dynamic: 'fallback' })
    sets.push({
      workflow,
      job,
      labels: flowList(shardRunsOn({ peerOutcome: 'success', deliverOutcome: 'success' }), 'ready output'),
      dynamic: 'ready',
    })
    sets.push({
      workflow,
      job,
      labels: flowList(shardRunsOn({ peerOutcome: 'failure', deliverOutcome: 'success' }), 'unready output'),
      dynamic: 'unready',
    })
  }
  return sets
}

function assertExclusive(workflow, source) {
  for (const entry of jobLabelSets(workflow, source)) {
    assert.equal(
      entry.labels.includes('heavy') && entry.labels.includes('mutation'),
      false,
      `${workflow} ${entry.job} (${entry.dynamic ?? 'static'}) cannot require both heavy and mutation: ${JSON.stringify(entry.labels)}`,
    )
  }
}

function mutateJobRunsOn(source, job, value) {
  const start = source.indexOf(`  ${job}:\n`)
  assert.notEqual(start, -1, `job ${job} must exist`)
  const match = /runs-on: [^\n]+/u.exec(source.slice(start))
  assert.notEqual(match, null, `job ${job} must have runs-on`)
  const index = start + match.index
  return `${source.slice(0, index)}runs-on: ${value}${source.slice(index + match[0].length)}`
}

function assertExactJob(workflow, source, job, expected) {
  const labels = jobLabelSets(workflow, source).find((entry) => entry.job === job && entry.dynamic === undefined)?.labels
  assert.notEqual(labels, undefined, `${workflow} ${job} must declare a static runs-on`)
  assert.deepEqual(labels, expected, `${workflow} ${job} runner labels drifted`)
}

function assertRouting(source) {
  const ci = source['ci.yml']
  const nightly = source['heavy-nightly.yml']
  const mutation = source['mutation-nightly.yml']
  assertExactJob('ci.yml', ci, 'heavy', ['self-hosted', 'heavy'])
  assertExactJob('heavy-nightly.yml', nightly, 'heavy-nightly', ['self-hosted', 'heavy'])
  assertExactJob('mutation-nightly.yml', mutation, 'plan', ['self-hosted', 'mutation', 'mutation-hub'])
  assertExactJob('mutation-nightly.yml', mutation, 'collect', ['self-hosted', 'mutation', 'mutation-hub'])
  const ready = shardRunsOn({ peerOutcome: 'success', deliverOutcome: 'success' })
  const fallback = shardRunsOn({ peerOutcome: 'failure', deliverOutcome: 'success' })
  assert.equal(ready, '["self-hosted","mutation"]')
  assert.equal(fallback, '["self-hosted","mutation","mutation-hub"]')
  assert.equal(shardRunsOn({ peerOutcome: 'success', deliverOutcome: 'failure' }), fallback)
  const outputs = shardsFallbackOutputs(mutation).map((labels) => JSON.stringify(labels))
  assert.deepEqual(outputs, [JSON.stringify(JSON.parse(fallback))], 'the workflow fallback output equals the script fallback')
  assertPlanOutputWiring(mutation)
  for (const name of workflows) assertExclusive(name, source[name])
}

test('heavy and mutation runner labels are exact and never require both labels', () => {
  const source = Object.fromEntries(workflows.map((name) => [name, readWorkflow(name)]))
  assertRouting(source)
  assert.throws(
    () => assertRouting({ ...source, 'ci.yml': mutateJobRunsOn(source['ci.yml'], 'heavy', '[self-hosted, heavy, mutation]') }),
    /cannot require both heavy and mutation|runner labels drifted/u,
    'a heavy job that also asks for mutation must turn the guard red',
  )
  assert.throws(
    () => assertRouting({
      ...source,
      'heavy-nightly.yml': mutateJobRunsOn(source['heavy-nightly.yml'], 'heavy-nightly', '[self-hosted, heavy, mutation]'),
    }),
    /cannot require both heavy and mutation|runner labels drifted/u,
    'a heavy-nightly job that also asks for mutation must turn the guard red',
  )
  assert.throws(
    () => assertRouting({
      ...source,
      'mutation-nightly.yml': mutateJobRunsOn(source['mutation-nightly.yml'], 'plan', '[self-hosted, mutation]'),
    }),
    /runner labels drifted/u,
    'dropping mutation-hub from the plan job must turn the guard red',
  )
  assert.throws(
    () => assertRouting({
      ...source,
      'mutation-nightly.yml': mutateJobRunsOn(source['mutation-nightly.yml'], 'collect', '[self-hosted, mutation]'),
    }),
    /runner labels drifted/u,
    'dropping mutation-hub from the collect job must turn the guard red',
  )
  const brokenFallback = source['mutation-nightly.yml'].replace(
    'shards_runs_on=["self-hosted","mutation","mutation-hub"]',
    'shards_runs_on=["self-hosted","mutation","mutation-hub","heavy"]',
  )
  assert.notEqual(brokenFallback, source['mutation-nightly.yml'])
  assert.throws(
    () => assertRouting({ ...source, 'mutation-nightly.yml': brokenFallback }),
    /cannot require both heavy and mutation|fallback output equals/u,
    'a fallback shard output that also requires heavy must turn the guard red',
  )
  const unknownDynamic = source['mutation-nightly.yml'].replace('fromJSON(needs.plan.outputs.shards_runs_on)', 'fromJSON(needs.plan.outputs.unknown_output)')
  assert.throws(
    () => assertRouting({ ...source, 'mutation-nightly.yml': unknownDynamic }),
    /unsupported dynamic runs-on/u,
    'an unresolved dynamic output must fail instead of silently passing',
  )
  const summaryRedirect = source['mutation-nightly.yml'].replace('>> "$GITHUB_OUTPUT"', '>> "$GITHUB_STEP_SUMMARY"')
  assert.notEqual(summaryRedirect, source['mutation-nightly.yml'])
  assert.throws(
    () => assertRouting({ ...source, 'mutation-nightly.yml': summaryRedirect }),
    /shards_runs_on|GITHUB_OUTPUT/u,
    'redirecting the fallback output to GITHUB_STEP_SUMMARY must turn the guard red',
  )
  const wrongOutputWiring = source['mutation-nightly.yml'].replace(
    'shards_runs_on: ${{ steps.summarize.outputs.shards_runs_on }}',
    'shards_runs_on: ${{ steps.other.outputs.shards_runs_on }}',
  )
  assert.notEqual(wrongOutputWiring, source['mutation-nightly.yml'])
  assert.throws(
    () => assertRouting({ ...source, 'mutation-nightly.yml': wrongOutputWiring }),
    /steps\.summarize/u,
    'a broken plan job output wiring must turn the guard red',
  )
})

test('plan fallback writes shards_runs_on to real GITHUB_OUTPUT', () => {
  const source = readWorkflow('mutation-nightly.yml')
  const outputs = executePlanFallback(source)
  assert.equal(outputs.shards_runs_on, shardRunsOn({ peerOutcome: 'failure', deliverOutcome: 'success' }))
})

test('target runners match each job label set as a table', () => {
  const runners = [
    { name: 'mac-mini heavy', labels: ['self-hosted', 'heavy'] },
    { name: 'macbook heavy', labels: ['self-hosted', 'heavy'] },
    { name: 'mac-mini mutation', labels: ['self-hosted', 'mutation', 'mutation-hub'] },
    { name: 'macbook mutation', labels: ['self-hosted', 'mutation'] },
  ]
  const matches = (required) => runners.filter((runner) => required.every((label) => runner.labels.includes(label))).map((runner) => runner.name)
  const cases = [
    ['heavy', ['self-hosted', 'heavy'], ['mac-mini heavy', 'macbook heavy']],
    ['mutation-hub', ['self-hosted', 'mutation', 'mutation-hub'], ['mac-mini mutation']],
    ['shards ready', JSON.parse(shardRunsOn({ peerOutcome: 'success', deliverOutcome: 'success' })), ['mac-mini mutation', 'macbook mutation']],
    ['shards unready', JSON.parse(shardRunsOn({ peerOutcome: 'failure', deliverOutcome: 'success' })), ['mac-mini mutation']],
  ]
  for (const [label, required, expected] of cases) assert.deepEqual(matches(required), expected, `${label} runner matches changed`)
})
