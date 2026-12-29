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
 * `npm run test:negative-controls` for each passing budget check.
 *
 * Normal measurement runs wait up to 180 seconds for the host's one-minute load
 * per available CPU to fall below `BUDGET_MAX_LOAD` (default 0.7), rechecking
 * every 15 seconds; if it stays above, the run exits 3 with `BLOCKED-ENV`
 * before starting a host or writing a result line. Fault runs (`--fault`) skip
 * that precheck because the injected over-budget fixture, not the host load,
 * decides the verdict; load can only make an injected latency slower.
 * `BUDGET_LOADAVG` and `BUDGET_LOAD_WAIT_MS` are test-only overrides.
 *
 * Usage:
 *   node scripts/lanes/budget.mjs [--samples <n>] [--warmup <n>] [--json <path>]
 *   node scripts/lanes/budget.mjs --fault <id>
 *   node scripts/lanes/budget.mjs --list
 */

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { availableParallelism, loadavg, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { runScript } from '../cli-entry.mjs'
import { consumerBuild } from '../build/build-artifact.mjs'
import { hostIdentityFor, installSignalCleanup, startDshHost } from '../lib/dsh-host-session.mjs'
import { createScenarioContext } from '../lib/context.mjs'
import { createDefaultFixture } from '../lib/fixture.mjs'
import { instructionJson, startScriptedModel, text, tool } from '../lib/scripted-model.mjs'
import { BUDGET_RATCHET } from '../../tools/invariant-rules.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const CATALOG_PATH = 'tests/acceptance/invariants.json'
const TOOL_SCHEMA_GUARD = 'tests/guards/tool-schema-budget.test.mjs'
const DEFAULT_MAX_LOAD = 0.7
const BLOCKED_ENV_EXIT_CODE = 3
/** Longest a normal measurement waits for the host load to fall below the threshold. */
const LOAD_WAIT_TIMEOUT_MS = 180_000
/** How often the bounded wait rechecks the host load. */
const LOAD_POLL_INTERVAL_MS = 15_000

/** Default samples and warmup for every meter. */
export const DEFAULT_SAMPLES = 20
export const DEFAULT_WARMUP = 3

/**
 * The ratio of declared baseline the latency fault injects per target key. It
 * sits just above {@link BUDGET_RATCHET} so the faulted run must cross the
 * contract's ceiling (overview 10 ms → ≈31 ms, inbox 5 ms → ≈15.5 ms).
 */
const FAULT_BASELINE_MULTIPLIER = BUDGET_RATCHET + 0.1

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
      description: `Every overview/inbox sample carries a fixed delay of ${FAULT_BASELINE_MULTIPLIER}× the declared baseline of its key, so the ${BUDGET_RATCHET}× target must fail.`,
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
  [
    'progress-rows-per-delivery-over-target',
    {
      id: 'progress-rows-per-delivery-over-target',
      metric: 'progress-rows-per-delivery',
      description: 'The measured delivery sequence reports one extra topic-reported row, so target 1 must fail.',
    },
  ],
])

/**
 * Evaluate the machine-load precheck. A measurement is blocked when the
 * one-minute load per available CPU exceeds `maxLoad`.
 *
 * @param {{load1?: number, parallelism?: number, maxLoad?: number}} [input] Values to evaluate.
 * @returns {{blocked: boolean, load1: number, parallelism: number, maxLoad: number, ratio: number}} Decision.
 */
export function budgetLoadStatus(input = {}) {
  const load1 = input.load1 ?? loadavg()[0]
  const parallelism = input.parallelism ?? availableParallelism()
  const maxLoad = input.maxLoad ?? DEFAULT_MAX_LOAD
  if (!Number.isFinite(load1) || load1 < 0) throw new Error('load average must be a non-negative finite number')
  if (!Number.isSafeInteger(parallelism) || parallelism < 1) throw new Error('available parallelism must be a positive integer')
  if (!Number.isFinite(maxLoad) || maxLoad < 0) throw new Error('BUDGET_MAX_LOAD must be a non-negative finite number')
  const ratio = load1 / parallelism
  return { blocked: ratio > maxLoad, load1, parallelism, maxLoad, ratio }
}

/**
 * Read the load precheck from the environment. `BUDGET_LOADAVG` is a
 * deterministic test override; normal runs use the host's one-minute load.
 *
 * @param {NodeJS.ProcessEnv} [env] Environment to read.
 * @returns {ReturnType<typeof budgetLoadStatus>} Decision.
 */
export function budgetEnvironment(env = process.env) {
  const load1 = env.BUDGET_LOADAVG === undefined ? loadavg()[0] : Number(env.BUDGET_LOADAVG)
  const maxLoad = env.BUDGET_MAX_LOAD === undefined ? DEFAULT_MAX_LOAD : Number(env.BUDGET_MAX_LOAD)
  return budgetLoadStatus({ load1, parallelism: availableParallelism(), maxLoad })
}

/** Print the blocked marker without starting a measurement or writing a report. */
function printBlockedEnvironment(status) {
  console.error(`BLOCKED-ENV load1=${status.load1.toFixed(3)} parallelism=${String(status.parallelism)} ratio=${status.ratio.toFixed(3)} maxLoad=${String(status.maxLoad)}`)
}

/** Wait without busy-spinning. */
function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

/**
 * The bounded load wait a measurement uses. `BUDGET_LOAD_WAIT_MS` is a
 * test-only override and may only shorten the production bound.
 *
 * An empty or whitespace-only value means "not set" (KI-89): `Number('')` is
 * 0, which would otherwise turn a bounded wait into no wait at all. Every other
 * non-integer or out-of-range value still fails loudly.
 *
 * @param {NodeJS.ProcessEnv} [env] Environment to read.
 * @returns {number} Wait bound in milliseconds.
 * @throws {Error} When the override is not an integer inside the production bound.
 */
export function loadWaitTimeout(env = process.env) {
  const raw = env.BUDGET_LOAD_WAIT_MS
  if (raw === undefined) return LOAD_WAIT_TIMEOUT_MS
  const trimmed = raw.trim()
  if (trimmed === '') return LOAD_WAIT_TIMEOUT_MS
  const timeoutMs = Number(trimmed)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > LOAD_WAIT_TIMEOUT_MS) {
    throw new Error(`BUDGET_LOAD_WAIT_MS must be an integer between 0 and ${String(LOAD_WAIT_TIMEOUT_MS)}`)
  }
  return timeoutMs
}

/**
 * Wait, bounded, for the one-minute load per available CPU to fall below the
 * threshold before a measurement starts.
 *
 * @param {{read?: () => ReturnType<typeof budgetLoadStatus>, sleep?: (ms: number) => Promise<void>, now?: () => number, timeoutMs?: number, pollMs?: number}} [options] Injectable edges for the guard test.
 * @returns {Promise<{started: boolean, waitedMs: number, status: ReturnType<typeof budgetLoadStatus>}>} Whether a measurement may start, how long it waited, and the last reading.
 * @throws {Error} When the injected bounds are not integers.
 */
export async function waitForBudgetLoad(options = {}) {
  const read = options.read ?? budgetEnvironment
  const sleep = options.sleep ?? delay
  const now = options.now ?? Date.now
  const timeoutMs = options.timeoutMs ?? LOAD_WAIT_TIMEOUT_MS
  const pollMs = options.pollMs ?? LOAD_POLL_INTERVAL_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) throw new Error('timeoutMs must be a non-negative integer')
  if (!Number.isSafeInteger(pollMs) || pollMs < 1) throw new Error('pollMs must be a positive integer')
  const startedAt = now()
  let status = read()
  while (status.blocked) {
    const waitedMs = now() - startedAt
    if (waitedMs >= timeoutMs) return { started: false, waitedMs, status }
    await sleep(Math.min(pollMs, timeoutMs - waitedMs))
    status = read()
  }
  return { started: true, waitedMs: now() - startedAt, status }
}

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

/**
 * Run the `panel-api-latency` meter on a real host.
 *
 * @param {object} input Options.
 * @returns {Promise<object>} Metric row.
 */
async function panelApiLatencyMetric({ samples, warmup, fault }) {
  const check = budgetCheck('panel-api-latency')
  const targets = latencyTargetsOf(check)
  const faultDelay = (key) => (fault ? check.baselineMs[key] * FAULT_BASELINE_MULTIPLIER : 0)
  const model = await startScriptedModel()
  let runRoot = null
  let host = null
  const uninstall = installSignalCleanup(() => closeMetricResources({ host, model, runRoot }))
  try {
    runRoot = await mkdtemp(join(tmpdir(), 'cowork-budget-latency-'))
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
    host = await startDshHost({
      build: await consumerBuild(root),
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
    const overviewMs = await samplePanelRoute(ctx, `/api/cowork.overview?sessionId=${encodeURIComponent(masterId)}`, warmup, samples, faultDelay('overview'))
    const inboxMs = await samplePanelRoute(ctx, `/api/cowork.inbox?sessionId=${encodeURIComponent(masterId)}`, warmup, samples, faultDelay('inbox'))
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
    uninstall()
    await closeMetricResources({ host, model, runRoot })
  }
}

/** Round one duration for the machine-readable evidence. */
function roundMs(value) {
  return Number(value.toFixed(3))
}

/**
 * Close every resource opened by one scripted metric, even when an earlier
 * cleanup step throws. The host may be null when `startDshHost` failed before
 * returning a handle; the model and temporary fixture still need teardown.
 *
 * @param {{host: {stop: () => Promise<void>}|null, model: {close: () => Promise<void>}, runRoot: string|null}} resources Resources.
 * @returns {Promise<void>} Resolves after every teardown attempt.
 */
async function closeMetricResources({ host, model, runRoot }) {
  try {
    if (host !== null) await host.stop()
  } finally {
    try {
      await model.close()
    } finally {
      if (runRoot !== null) await rm(runRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  }
}

/** The handoff the delivery sequence runs after its progress report. */
const PROGRESS_HANDOFF = {
  status: 'done',
  summary: '准备交付',
  verification: [{ command: 'npm run test:budget', exitCode: 0, evidence: '脚本模型驱动一次交付' }],
}

/** Whether a topic turn is the delivery sequence under test. */
function deliverySequencePrompt(prompt, done) {
  return prompt.includes('BUDGET-DELIVERY') || done('cowork_topic_report') || done('cowork_handoff')
}

/** The master side of the progress fixture: init, then route one topic. */
function progressMasterReply(prompt, done) {
  if (prompt.includes('cowork_project_init') && !done('cowork_project_init')) return tool('cowork_project_init', {})
  if (prompt.includes('cowork_route') && !done('cowork_route')) {
    return tool('cowork_route', { intent: '预算交付序列', brief: '测量一次交付的进度记录条数。', forceCreate: true, title: '预算交付', scope: '预算测量' })
  }
  return text('Done.')
}

/** The topic side of the progress fixture: one report, then one handoff. */
function progressTopicReply(prompt, done) {
  if (!deliverySequencePrompt(prompt, done)) return null
  if (done('cowork_handoff')) return text('Done.')
  if (done('cowork_topic_report')) return tool('cowork_handoff', PROGRESS_HANDOFF)
  return tool('cowork_topic_report', { summary: '准备交付', kind: 'progress' })
}

/** The scripted model handler for the delivery-progress meter. */
function progressHandler({ role, prompt, toolResults }) {
  const done = (name) => toolResults.some((result) => result.toolName === name)
  if (role === 'master') return progressMasterReply(prompt, done)
  if (role === 'topic') return progressTopicReply(prompt, done) ?? text('Acknowledged.')
  return text('Acknowledged.')
}

/**
 * Run the `progress-rows-per-delivery` meter on a real host: one master routes
 * a topic, the topic reports progress, then hands off in the same turn, and the
 * meter counts the `topic-reported` activity rows the sequence wrote.
 *
 * @returns {Promise<object>} Metric row.
 */
async function progressRowsMetric(fault = null) {
  const check = budgetCheck('progress-rows-per-delivery')
  const target = check.target
  if (typeof target !== 'number' || !Number.isFinite(target) || target <= 0) {
    throw new Error('progress-rows-per-delivery needs a positive count target')
  }
  const model = await startScriptedModel()
  let runRoot = null
  let host = null
  const uninstall = installSignalCleanup(() => closeMetricResources({ host, model, runRoot }))
  try {
    runRoot = await mkdtemp(join(tmpdir(), 'cowork-budget-progress-'))
    const fixture = await createDefaultFixture(runRoot)
    model.setHandler(progressHandler)
    host = await startDshHost({
      build: await consumerBuild(root),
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
    const ctx = createScenarioContext({ scenarioId: 'budget-progress-rows', fixture, host, model })
    const master = await ctx.createSession({ cwd: fixture.path, agentPreset: 'cowork-master' })
    const masterId = master.sessionId
    await ctx.promptForTool(masterId, 'Call cowork_project_init exactly once with no arguments.', 'cowork_project_init')
    await ctx.promptForTool(
      masterId,
      'Call cowork_route exactly once with these arguments (JSON): {"intent":"预算交付序列","brief":"测量一次交付的进度记录条数。","forceCreate":true,"title":"预算交付","scope":"预算测量"}',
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
    const value = fault === null ? events.length : Math.max(events.length, target) + 1
    return {
      metric: 'count',
      env: 'budget',
      value,
      target,
      baseline: check.baseline,
      passed: value <= target,
      topicId,
      ...(fault === null ? {} : { fault: fault.id }),
    }
  } finally {
    uninstall()
    await closeMetricResources({ host, model, runRoot })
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
  // The guard is an independent test runner. Strip the parent test context so a
  // guard test that spawns the budget lane still gets plain TAP on stdout.
  const result = spawnSync('node', ['--test', TOOL_SCHEMA_GUARD], {
    cwd: root,
    encoding: 'utf8',
    timeout: 300_000,
    env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  })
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
 * Measure only the metric one fault targets. A fault does not need the other
 * metrics, and the tool-schema fault must not start a host: otherwise a pure
 * fixture would depend on the host environment.
 *
 * @param {{id: string, metric: string}} fault Active fault.
 * @returns {Promise<object>} The faulted metric row.
 */
async function measureFaultMetric(fault) {
  if (fault.metric === 'panel-api-latency') {
    return panelApiLatencyMetric({ samples: DEFAULT_SAMPLES, warmup: DEFAULT_WARMUP, fault })
  }
  if (fault.metric === 'tool-schema-bytes') return toolSchemaBytesMetric(fault)
  if (fault.metric === 'progress-rows-per-delivery') return progressRowsMetric(fault)
  throw new Error(`fault ${fault.id} names an unregistered metric ${fault.metric}`)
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
  const row = await measureFaultMetric(fault)
  if (row.passed) throw new Error(`fault ${id} did not make ${fault.metric} fail; the negative control proves nothing`)
  const detail = fault.metric === 'panel-api-latency'
    ? `p95 overview ${row.p95Ms.overview.toFixed(1)}ms / inbox ${row.p95Ms.inbox.toFixed(1)}ms over target ${JSON.stringify(row.targetMs)}`
    : `measured ${String(row.value)} over target ${String(row.target)}`
  console.log(`EXPECTED-FAILURE ${fault.metric}: ${detail}`)
  process.exitCode = 1
}

/** The parsed CLI values. */
function parseBudgetArgs() {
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
  return values
}

/** One positive integer option, or the declared default. */
function positiveOption(value, fallback, name) {
  const number = value === undefined ? fallback : Number(value)
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`${name} must be a positive integer`)
  return number
}

/** One non-negative integer option, or the declared default. */
function nonNegativeOption(value, fallback, name) {
  const number = value === undefined ? fallback : Number(value)
  if (!Number.isSafeInteger(number) || number < 0) throw new Error(`${name} must be a non-negative integer`)
  return number
}

/** The sample and warmup counts one run uses. */
function sampleOptions(values) {
  return {
    samples: positiveOption(values.samples, DEFAULT_SAMPLES, '--samples'),
    warmup: nonNegativeOption(values.warmup, DEFAULT_WARMUP, '--warmup'),
  }
}

/** Print the metric and fault inventory. */
function printBudgetList() {
  for (const id of requiredMetricIds()) console.log(`metric ${id}`)
  for (const fault of BUDGET_FAULTS.values()) console.log(`fault ${fault.id} → ${fault.metric}: ${fault.description}`)
}

/** Write the JSON report when the caller asked for a file. */
async function writeBudgetReport(values, report) {
  if (values.json === undefined) return
  const { writeFileSync } = await import('node:fs')
  writeFileSync(resolve(root, values.json), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
}

/** The panel latency line. */
function latencyLine(overview) {
  return `panel-api-latency: overview p95 ${overview.p95Ms.overview.toFixed(1)}ms (target ${String(overview.targetMs.overview)}), inbox p95 ${overview.p95Ms.inbox.toFixed(1)}ms (target ${String(overview.targetMs.inbox)}) → ${overview.passed ? 'PASS' : 'FAIL'}`
}

/** The tool schema line. */
function schemaLine(schema) {
  return `tool-schema-bytes: ${String(schema.value)} B / ${String(schema.target)} B → ${schema.passed ? 'PASS' : 'FAIL'}`
}

/** The delivery progress line. */
function progressLine(progress) {
  return `progress-rows-per-delivery: ${String(progress.value)} row(s) / target ${String(progress.target)} → ${progress.passed ? 'PASS' : 'FAIL'} (owner R12)`
}

/** The blocked refresh line. */
function refreshLine(refresh) {
  return `panel-refresh-budget: ${String(refresh.state)} — ${String(refresh.reason)}`
}

/** Print the measured metrics and the blocked row. */
function printBudgetReport(report) {
  console.log(latencyLine(report.metrics['panel-api-latency']))
  console.log(schemaLine(report.metrics['tool-schema-bytes']))
  console.log(progressLine(report.metrics['progress-rows-per-delivery']))
  console.log(refreshLine(report.metrics['panel-refresh-budget']))
}

/** Fail the lane when a required metric did not pass. */
function assertBudgetResult(report) {
  if (report.result === 'pass') return
  const failed = report.required.filter((id) => report.metrics[id]?.passed !== true)
  throw new Error(`budget lane failed: ${failed.join(', ')}`)
}

/** Run every metric, write the report, and print the verdict. */
async function recordBudget(values) {
  const options = sampleOptions(values)
  const report = await runBudget(options)
  await writeBudgetReport(values, report)
  printBudgetReport(report)
  assertBudgetResult(report)
  console.log(`PASS budget: ${report.required.length} required metrics, ${String(options.samples)} samples (${String(options.warmup)} warmup)`)
}

/** Dispatch the CLI mode. */
async function dispatchBudget(values) {
  if (values.help) {
    console.log('usage: node scripts/lanes/budget.mjs [--samples <n>] [--warmup <n>] [--json <path>] | --fault <id> | --list')
    console.log('environment: BUDGET_MAX_LOAD (default 0.7); BUDGET_LOAD_WAIT_MS (test bound); exit 3 = BLOCKED-ENV')
    return
  }
  if (values.list) return printBudgetList()
  if (values.fault !== undefined) return runFault(values.fault)
  const load = await waitForBudgetLoad({ timeoutMs: loadWaitTimeout() })
  if (!load.started) {
    printBlockedEnvironment(load.status)
    process.exitCode = BLOCKED_ENV_EXIT_CODE
    return
  }
  // Resolve a missing host before starting a standalone build or metric resources.
  if (!process.env.DSH_GATE_MODE && !process.env.DSH_BUILD_GENERATION) {
    hostIdentityFor({ role: 'latest', packageJson: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) })
  }
  return recordBudget(values)
}

async function main() {
  await dispatchBudget(parseBudgetArgs())
}

runScript(import.meta.url, main, 'budget')
