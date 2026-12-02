#!/usr/bin/env node
/**
 * The budget lane.
 *
 * Measures the non-functional promises on a real DSH host with fixed fixtures
 * and a fixed load, then reports p50/p95, sample counts, and the pass/fail
 * verdict against the targets declared in `tests/acceptance/invariants.json`:
 *
 * - `panel-api-latency`: overview and inbox GET latency on a three-topic
 *   fixture, warmup then samples.
 * - `panel-refresh-budget`: deliberately not measured here. The DOM-visible
 *   refresh sample belongs to the browser lane (V7); recording API latency as a
 *   refresh time would be a different fact. The row stays blocked with its
 *   exit condition.
 * - `progress-rows-per-delivery`: `topic-reported` activity rows written by one
 *   report→handoff delivery sequence. Its target is one; the current product
 *   writes two.
 * - `tool-schema-bytes`: the serialized tool schema size, read from the owning
 *   guard so there is one budget, not a second copy.
 *
 * `--fault <id>` runs the same metric evaluation against a controlled
 * over-budget fixture (a fixed delay or an inflated sample) and exits non-zero
 * with `EXPECTED-FAILURE <metric>: ...`; that is the runner behind
 * `npm run verify:negative` for each passing budget check.
 *
 * Usage:
 *   node scripts/evidence/budget.mjs [--samples <n>] [--warmup <n>] [--json <path>]
 *   node scripts/evidence/budget.mjs --fault <id>
 *   node scripts/evidence/budget.mjs --list
 */

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { startDshHost } from './dsh-host-session.mjs'
import { createScenarioContext } from '../../tests/e2e/support/context.mjs'
import { createDefaultFixture } from '../../tests/e2e/support/fixture.mjs'
import { startScriptedModel, text, tool } from '../../tests/e2e/support/scripted-model.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const CATALOG_PATH = 'tests/acceptance/invariants.json'
const TOOL_SCHEMA_GUARD = 'tests/guards/tool-schema-budget.test.mjs'
const TOOL_SCHEMA_CONSTANT = 'TOOL_SCHEMA_BUDGET_BYTES'

/** Default samples and warmup for every meter. */
export const DEFAULT_SAMPLES = 20
export const DEFAULT_WARMUP = 3

/**
 * Controlled over-budget faults, one per passing budget check. A fault runs the
 * same evaluation function against an over-budget acquisition; it never edits
 * product code and never inverts an assertion.
 *
 * @type {Map<string, {id: string, metric: string, description: string}>}
 */
export const BUDGET_FAULTS = new Map([
  [
    'panel-api-latency-over-budget',
    {
      id: 'panel-api-latency-over-budget',
      metric: 'panel-api-latency',
      description: 'Every overview/inbox sample carries a fixed delay above the target, so the metric must fail.',
    },
  ],
  [
    'tool-schema-bytes-over-budget',
    {
      id: 'tool-schema-bytes-over-budget',
      metric: 'tool-schema-bytes',
      description: 'The measured schema size is the owned budget plus a fixed inflation, so the metric must fail.',
    },
  ],
])

/**
 * Read one repository JSON file.
 *
 * @param {string} rel Repo-relative path.
 * @returns {unknown} Parsed JSON.
 */
function readJson(rel) {
  return JSON.parse(readFileSync(join(root, rel), 'utf8'))
}

/**
 * The catalog budget check with the given id.
 *
 * @param {string} id Check id.
 * @returns {object} The check record.
 */
function budgetCheck(id) {
  const catalog = readJson(CATALOG_PATH)
  for (const invariant of catalog.invariants ?? []) {
    for (const check of invariant.checks ?? []) {
      if (check.id === id) return check
    }
  }
  throw new Error(`budget metric ${id} is not declared in ${CATALOG_PATH}`)
}

/**
 * The nearest-rank percentile of one sample set.
 *
 * @param {number[]} values Samples.
 * @param {number} percentile 0..100.
 * @returns {number} The nearest-rank percentile.
 */
export function percentileOf(values, percentile) {
  if (values.length === 0) throw new Error('a percentile needs at least one sample')
  const sorted = [...values].sort((left, right) => left - right)
  const rank = Math.ceil((percentile / 100) * sorted.length)
  return sorted[Math.max(0, Math.min(rank - 1, sorted.length - 1))]
}

/**
 * The summary of one latency sample set.
 *
 * @param {number[]} values Samples in milliseconds.
 * @param {number} targetMs Declared target.
 * @returns {{samples: number, p50Ms: number, p95Ms: number, targetMs: number, passed: boolean}} Summary.
 */
export function summarizeLatency(values, targetMs) {
  const p50Ms = percentileOf(values, 50)
  const p95Ms = percentileOf(values, 95)
  return { samples: values.length, p50Ms, p95Ms, targetMs, passed: p95Ms <= targetMs }
}

/**
 * Whether every key of one target object has a matching baseline object.
 *
 * @param {object} baseline Baseline object.
 * @param {object} target Target object.
 * @returns {boolean} True when the keys agree.
 */
function sameKeys(baseline, target) {
  const keys = Object.keys(baseline).sort()
  return keys.length > 0 && JSON.stringify(keys) === JSON.stringify(Object.keys(target).sort())
}

/**
 * The latency targets of one catalog check, as `{overview, inbox}`.
 *
 * @param {object} check Catalog budget check.
 * @returns {{overview: number, inbox: number}} Targets.
 */
function latencyTargetsOf(check) {
  const targets = check.targetMs
  if (targets === null || typeof targets !== 'object' || Array.isArray(targets)) {
    throw new Error(`${check.id}: targetMs must be an object of per-metric targets`)
  }
  if (!sameKeys(check.baselineMs, targets)) {
    throw new Error(`${check.id}: targetMs keys must match baselineMs keys`)
  }
  for (const value of Object.values(targets)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new Error(`${check.id}: every target must be a positive number`)
    }
  }
  return targets
}

/**
 * Sample one panel route repeatedly. Every sample is a real request against the
 * running host; the median and p95 are computed on the same array.
 *
 * @param {object} ctx Scenario context.
 * @param {string} path Panel path.
 * @param {number} warmup Warmup requests.
 * @param {number} samples Sample requests.
 * @param {number} [fixedDelayMs] Extra delay applied after each response (fault mode).
 * @returns {Promise<number[]>} Sample durations in milliseconds.
 */
async function samplePanelRoute(ctx, path, warmup, samples, fixedDelayMs = 0) {
  for (let index = 0; index < warmup; index += 1) {
    const response = await ctx.client.panelGet(path)
    if (response.status !== 200) throw new Error(`warmup GET ${path} returned ${String(response.status)}`)
  }
  const durations = []
  for (let index = 0; index < samples; index += 1) {
    const startedAt = performance.now()
    const response = await ctx.client.panelGet(path)
    const durationMs = performance.now() - startedAt
    if (response.status !== 200) throw new Error(`GET ${path} returned ${String(response.status)}`)
    durations.push(durationMs + fixedDelayMs)
  }
  return durations
}

/** The JSON arguments an instruction embeds after its tool name. */
function instructionJson(prompt) {
  const start = prompt.lastIndexOf('{"')
  if (start < 0) return null
  try {
    return JSON.parse(prompt.slice(start))
  } catch {
    return null
  }
}

/**
 * Run the `panel-api-latency` meter on a real host.
 *
 * @param {object} input Options.
 * @returns {Promise<object>} Metric row.
 */
async function panelApiLatencyMetric({ samples, warmup, fault }) {
  const check = budgetCheck('panel-api-latency')
  const targets = latencyTargetsOf(check)
  const delay = fault ? targets.overview + 1 : 0
  const model = await startScriptedModel()
  const runRoot = await mkdtemp(join(tmpdir(), 'cowork-budget-latency-'))
  const fixture = await createDefaultFixture(runRoot)
  model.setHandler(({ role, prompt, toolResults }) => {
    if (role !== 'master') return text('Acknowledged.')
    const done = (name) => toolResults.some((result) => result.toolName === name)
    if (prompt.includes('cowork_project_init') && !done('cowork_project_init')) return tool('cowork_project_init', {})
    if (prompt.includes('cowork_topic_create') && !done('cowork_topic_create')) {
      return tool('cowork_topic_create', instructionJson(prompt) ?? { title: 'Budget topic' })
    }
    return text('Done.')
  })
  const host = await startDshHost({
    patchRepoPath: fixture.path,
    profileName: 'cowork-budget-latency',
    prefix: 'cowork-budget-latency-',
    env: { DEEPSEEK_API_KEY: 'budget-scripted-key' },
    patchOptions: {
      enableDevRoutes: false,
      routing: false,
      idleAfterMs: 1,
      extraEntries: [
        '- id: llm-deepseek',
        '  config:',
        `    baseURL: ${model.origin}`,
        '    models:',
        '      - id: deepseek-flash',
        '        name: scripted-budget-flash',
        '        contextWindow: 200000',
        '- id: session-title-llm',
        '  disabled: true',
      ],
    },
  })
  try {
    const ctx = createScenarioContext({ scenarioId: 'budget-panel-api-latency', fixture, host, model })
    const master = await ctx.createSession({ cwd: fixture.path, agentPreset: 'cowork-master' })
    const masterId = master.sessionId
    await ctx.promptForTool(masterId, 'Call cowork_project_init exactly once with no arguments.', 'cowork_project_init')
    for (let index = 1; index <= 3; index += 1) {
      await ctx.promptForTool(
        masterId,
        `Call cowork_topic_create exactly once with these arguments (JSON): {"title":"Budget topic ${String(index)}"}`,
        'cowork_topic_create',
      )
    }
    const overviewMs = await samplePanelRoute(ctx, `/api/cowork.overview?sessionId=${encodeURIComponent(masterId)}`, warmup, samples, delay)
    const inboxMs = await samplePanelRoute(ctx, `/api/cowork.inbox?sessionId=${encodeURIComponent(masterId)}`, warmup, samples, delay)
    const overview = summarizeLatency(overviewMs, targets.overview)
    const inbox = summarizeLatency(inboxMs, targets.inbox)
    return {
      metric: 'latency-ms',
      env: 'budget',
      samples: { overview: overview.samples, inbox: inbox.samples },
      p50Ms: { overview: overview.p50Ms, inbox: inbox.p50Ms },
      p95Ms: { overview: overview.p95Ms, inbox: inbox.p95Ms },
      baselineMs: { ...check.baselineMs },
      targetMs: { ...targets },
      rawMs: { overview: overviewMs.map(roundMs), inbox: inboxMs.map(roundMs) },
      passed: overview.passed && inbox.passed,
      ...(fault ? { fault: fault.id } : {}),
    }
  } finally {
    await host.stop()
    await model.close()
    await rm(runRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

/** Round one duration for the machine-readable evidence. */
function roundMs(value) {
  return Number(value.toFixed(3))
}

/**
 * Run the `progress-rows-per-delivery` meter on a real host: one master routes
 * a topic, the topic reports progress, then hands off in the same turn, and the
 * meter counts the `topic-reported` activity rows the sequence wrote.
 *
 * @returns {Promise<object>} Metric row.
 */
async function progressRowsMetric() {
  const check = budgetCheck('progress-rows-per-delivery')
  const target = check.target
  if (typeof target !== 'number' || !Number.isFinite(target) || target <= 0) {
    throw new Error('progress-rows-per-delivery needs a positive count target')
  }
  const model = await startScriptedModel()
  const runRoot = await mkdtemp(join(tmpdir(), 'cowork-budget-progress-'))
  const fixture = await createDefaultFixture(runRoot)
  const HANDOFF = {
    status: 'done',
    summary: '预算 lane 的交付序列',
    verification: [{ command: 'npm run test:budget', exitCode: 0, evidence: '脚本模型驱动一次交付' }],
  }
  model.setHandler(({ role, prompt, toolResults }) => {
    const done = (name) => toolResults.some((result) => result.toolName === name)
    if (role === 'master') {
      if (prompt.includes('cowork_project_init') && !done('cowork_project_init')) return tool('cowork_project_init', {})
      if (prompt.includes('cowork_route') && !done('cowork_route')) {
        return tool('cowork_route', { intent: '预算交付序列', brief: '测量一次交付的进度记录条数。', forceCreate: true })
      }
      return text('Done.')
    }
    if (role === 'topic' && (prompt.includes('BUDGET-DELIVERY') || done('cowork_topic_report') || done('cowork_handoff'))) {
      if (done('cowork_handoff')) return text('Done.')
      if (done('cowork_topic_report')) return tool('cowork_handoff', HANDOFF)
      return tool('cowork_topic_report', { summary: '准备交付', kind: 'progress' })
    }
    return text('Acknowledged.')
  })
  const host = await startDshHost({
    patchRepoPath: fixture.path,
    profileName: 'cowork-budget-progress',
    prefix: 'cowork-budget-progress-',
    env: { DEEPSEEK_API_KEY: 'budget-scripted-key' },
    patchOptions: {
      enableDevRoutes: false,
      routing: false,
      idleAfterMs: 1,
      extraEntries: [
        '- id: llm-deepseek',
        '  config:',
        `    baseURL: ${model.origin}`,
        '    models:',
        '      - id: deepseek-flash',
        '        name: scripted-budget-flash',
        '        contextWindow: 200000',
        '- id: session-title-llm',
        '  disabled: true',
      ],
    },
  })
  try {
    const ctx = createScenarioContext({ scenarioId: 'budget-progress-rows', fixture, host, model })
    const master = await ctx.createSession({ cwd: fixture.path, agentPreset: 'cowork-master' })
    const masterId = master.sessionId
    await ctx.promptForTool(masterId, 'Call cowork_project_init exactly once with no arguments.', 'cowork_project_init')
    await ctx.promptForTool(
      masterId,
      'Call cowork_route exactly once with these arguments (JSON): {"intent":"预算交付序列","brief":"测量一次交付的进度记录条数。","forceCreate":true}',
      'cowork_route',
    )
    const topicId = await ctx.waitBriefedSession('topic')
    await ctx.client.waitIdle(topicId, { timeoutMs: 120_000 })
    await ctx.client.promptAndWait(
      topicId,
      'BUDGET-DELIVERY: call cowork_topic_report exactly once with {"summary":"准备交付","kind":"progress"}, then call cowork_handoff exactly once with the provided summary. Then stop.',
      { timeoutMs: 120_000 },
    )
    const events = (await ctx.activity()).filter((event) => event.type === 'topic-reported' && event.topicId === topicId)
    const value = events.length
    return {
      metric: 'count',
      env: 'budget',
      value,
      target,
      baseline: check.baseline,
      passed: value <= target,
      topicId,
    }
  } finally {
    await host.stop()
    await model.close()
    await rm(runRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

/**
 * Run the `tool-schema-bytes` meter by executing the owning guard and reading
 * the number it prints. The catalog target must equal the guard's budget; a
 * mismatch is a second budget and fails.
 *
 * @param {object} [fault] Active fault.
 * @returns {object} Metric row.
 */
function toolSchemaBytesMetric(fault) {
  const check = budgetCheck('tool-schema-bytes')
  const result = spawnSync('node', ['--test', TOOL_SCHEMA_GUARD], { cwd: root, encoding: 'utf8', timeout: 300_000 })
  if (result.status !== 0) throw new Error(`the tool-schema guard failed (exit ${String(result.status)}): ${result.stdout.slice(-2000)}`)
  const match = /# serialized tool schema: (\d+) B \/ (\d+) B/u.exec(result.stdout)
  if (match === null) throw new Error(`${TOOL_SCHEMA_GUARD} printed no serialized schema size`)
  const measured = Number(match[1])
  const guardBudget = Number(match[2])
  if (guardBudget !== check.target) {
    throw new Error(`tool-schema-bytes: catalog target ${String(check.target)} does not equal the guard budget ${String(guardBudget)}; the guard owns the number`)
  }
  const value = fault ? guardBudget + 1 : measured
  return {
    metric: 'bytes',
    env: 'budget',
    value,
    target: guardBudget,
    baseline: check.baseline,
    passed: value <= guardBudget,
    ...(fault ? { fault: fault.id } : {}),
  }
}

/**
 * The blocked `panel-refresh-budget` row. It is not measured here; V7 owns the
 * DOM-visible sample and only V7 may turn this row into a measurement.
 *
 * @returns {object} Metric row.
 */
function refreshBudgetRow() {
  const check = budgetCheck('panel-refresh-budget')
  return {
    metric: 'latency-ms',
    env: 'budget',
    state: check.state,
    targetMs: check.targetMs,
    reason: check.state === 'blocked'
      ? 'the DOM-visible refresh sample is owned by V7; API latency is not a substituted measurement'
      : 'not measured by the budget lane; the browser lane owns the refresh sample',
    passed: false,
  }
}

/**
 * Collect every budget metric. A missing/bocked catalog check is still a row so
 * the release evidence can say what was not measured and why.
 *
 * @param {{samples: number, warmup: number, fault?: object}} options Run options.
 * @returns {Promise<{metrics: object, warmup: number, samples: number}>} The budget section.
 */
async function collectMetrics({ samples, warmup, fault }) {
  const metrics = {}
  metrics['panel-api-latency'] = await panelApiLatencyMetric({ samples, warmup, fault: fault?.metric === 'panel-api-latency' ? fault : null })
  metrics['panel-refresh-budget'] = refreshBudgetRow()
  metrics['progress-rows-per-delivery'] = await progressRowsMetric()
  metrics['tool-schema-bytes'] = toolSchemaBytesMetric(fault?.metric === 'tool-schema-bytes' ? fault : null)
  return { metrics, warmup, samples }
}

/**
 * The metrics a run must pass: catalog checks in state `passing` that live in
 * the budget lane. Blocked or missing rows are reported, never promoted.
 *
 * @returns {string[]} Passing metric ids.
 */
function requiredMetricIds() {
  const catalog = readJson(CATALOG_PATH)
  return catalog.invariants.flatMap((invariant) => (invariant.checks ?? [])
    .filter((check) => check.lane === 'budget' && check.state === 'passing')
    .map((check) => check.id))
}

/**
 * Run every metric and decide the lane verdict.
 *
 * @param {{samples: number, warmup: number}} options Sample options.
 * @returns {Promise<object>} Result report.
 */
async function runBudget({ samples, warmup }) {
  const collected = await collectMetrics({ samples, warmup })
  const required = requiredMetricIds()
  const failed = required.filter((id) => collected.metrics[id]?.passed !== true)
  return {
    formatVersion: 1,
    command: 'npm run test:budget',
    generatedAt: new Date().toISOString(),
    env: 'budget',
    warmup: collected.warmup,
    samples: collected.samples,
    metrics: collected.metrics,
    required,
    result: failed.length === 0 ? 'pass' : 'fail',
  }
}

/**
 * Run one fault and print the marker the negative-control runner matches.
 *
 * @param {string} id Fault id.
 * @returns {Promise<void>}
 */
async function runFault(id) {
  const fault = BUDGET_FAULTS.get(id)
  if (fault === undefined) throw new Error(`unknown budget fault ${id}; registered: ${[...BUDGET_FAULTS.keys()].join(', ')}`)
  const { metrics } = await collectMetrics({ samples: DEFAULT_SAMPLES, warmup: DEFAULT_WARMUP, fault })
  const row = metrics[fault.metric]
  if (row === undefined) throw new Error(`fault ${id} names ${fault.metric}, which the lane did not measure`)
  if (row.passed) throw new Error(`fault ${id} did not make ${fault.metric} fail; the negative control proves nothing`)
  const detail = fault.metric === 'panel-api-latency'
    ? `p95 overview ${row.p95Ms.overview.toFixed(1)}ms / inbox ${row.p95Ms.inbox.toFixed(1)}ms over target ${JSON.stringify(row.targetMs)}`
    : `measured ${String(row.value)} over target ${String(row.target)}`
  console.log(`EXPECTED-FAILURE ${fault.metric}: ${detail}`)
  process.exitCode = 1
}

async function main() {
  const { values } = parseArgs({
    options: {
      samples: { type: 'string' },
      warmup: { type: 'string' },
      json: { type: 'string' },
      fault: { type: 'string' },
      list: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  if (values.help) {
    console.log('usage: node scripts/evidence/budget.mjs [--samples <n>] [--warmup <n>] [--json <path>] | --fault <id> | --list')
    return
  }
  if (values.list) {
    for (const id of requiredMetricIds()) console.log(`metric ${id}`)
    for (const fault of BUDGET_FAULTS.values()) console.log(`fault ${fault.id} → ${fault.metric}: ${fault.description}`)
    return
  }
  if (values.fault !== undefined) {
    await runFault(values.fault)
    return
  }
  const samples = values.samples === undefined ? DEFAULT_SAMPLES : Number(values.samples)
  const warmup = values.warmup === undefined ? DEFAULT_WARMUP : Number(values.warmup)
  if (!Number.isSafeInteger(samples) || samples < 1) throw new Error('--samples must be a positive integer')
  if (!Number.isSafeInteger(warmup) || warmup < 0) throw new Error('--warmup must be a non-negative integer')
  const report = await runBudget({ samples, warmup })
  const { writeFileSync } = await import('node:fs')
  if (values.json !== undefined) writeFileSync(resolve(root, values.json), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  const overview = report.metrics['panel-api-latency']
  const schema = report.metrics['tool-schema-bytes']
  const progress = report.metrics['progress-rows-per-delivery']
  console.log(`panel-api-latency: overview p95 ${overview.p95Ms.overview.toFixed(1)}ms (target ${String(overview.targetMs.overview)}), inbox p95 ${overview.p95Ms.inbox.toFixed(1)}ms (target ${String(overview.targetMs.inbox)}) → ${overview.passed ? 'PASS' : 'FAIL'}`)
  console.log(`tool-schema-bytes: ${String(schema.value)} B / ${String(schema.target)} B → ${schema.passed ? 'PASS' : 'FAIL'}`)
  console.log(`progress-rows-per-delivery: ${String(progress.value)} row(s) / target ${String(progress.target)} → ${progress.passed ? 'PASS' : 'FAIL'} (owner R12)`)
  console.log(`panel-refresh-budget: ${String(report.metrics['panel-refresh-budget'].state)} — ${String(report.metrics['panel-refresh-budget'].reason)}`)
  if (report.result !== 'pass') {
    throw new Error(`budget lane failed: ${report.required.filter((id) => report.metrics[id]?.passed !== true).join(', ')}`)
  }
  console.log(`PASS budget: ${report.required.length} required metrics, ${String(samples)} samples (${String(warmup)} warmup)`)
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`FAIL budget: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
