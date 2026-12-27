import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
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
