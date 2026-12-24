#!/usr/bin/env node
/**
 * Apply the `pr-gate` rule to the jobs it needs.
 *
 * `pr-gate` is the single required check. Every needed job must succeed, or be
 * skipped only when `scope` declared that job not required: `unit` may skip for
 * a docs-only change, and `heavy` may skip when `scope` says it is not required.
 * Any required job that skipped is logged and summarised as `required but
 * skipped`; a skipped heavy also carries the label hint because it is otherwise
 * easy to mistake for the docs case. When `scope` itself did not succeed, the
 * downstream decisions have no outputs to judge against: pr-gate reports only
 * the scope verdict and marks the other rows `not evaluated (scope failed)`.
 *
 * The CLI reads the same environment variable names the workflow step sets:
 * `SCOPE`, `STATIC`, `UNIT`, `HEAVY`, `DOCS_ONLY`, `HEAVY_REQUIRED`.
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { renderJobSummary, shortSha, writeJobSummary } from '../lib/job-summary.mjs'

const JOB_RESULTS = new Set(['success', 'failure', 'cancelled', 'skipped'])
const HEAVY_REQUIREMENTS = new Set(['required', 'skip'])

/** Normalize a workflow boolean string or boolean to a boolean. */
function isTrue(value) {
  if (value === true) return true
  if (value === false) return false
  return String(value ?? '').trim().toLowerCase() === 'true'
}

/** Validate one job result; an unexpected value is a failure, never a pass. */
function resultOf(name, result) {
  if (!JOB_RESULTS.has(result)) return `${name} has unexpected result ${String(result)}`
  return null
}

/**
 * Evaluate one `needs` set against the pr-gate rule.
 *
 * @param {{ scope?: string, static?: string, unit?: string, heavy?: string,
 *   docsOnly?: boolean | string, heavyRequired?: string }} input
 *   Job results and the two scope outputs that drive allowed skips.
 * @returns {{ ok: boolean, errors: string[], lines: string[] }} Verdict and
 *   rendered lines (`ok`/`skip`/`::error::`) preserving the job order.
 */
/**
 * Summary for the `pr-gate` job.
 *
 * @param {{input: object, verdict: {ok: boolean, errors: string[], rows: object[]},
 *   event?: string, base?: string|null, head?: string|null}} input Job results and verdict.
 * @returns {string} Summary Markdown.
 */
export function renderPrGateSummary({ input, verdict, event = 'local', base = null, head = null }) {
  const rows = (verdict.rows ?? []).map((row) => [
    row.job,
    row.result ?? 'missing',
    row.required,
    row.verdict,
    row.reason,
  ])
  return renderJobSummary({
    title: 'Require all checks to pass',
    status: verdict.ok ? 'passed' : 'failed',
    conclusion: verdict.ok
      ? 'all required jobs succeeded or were skipped by scope'
      : `${String(verdict.errors.length)} job check(s) failed: ${verdict.errors.join('; ')}`,
    inputs: [
      { label: 'event', value: event },
      { label: 'base', value: shortSha(base) },
      { label: 'head', value: shortSha(head) },
      { label: 'docs_only', value: String(input.docsOnly) },
      { label: 'heavy_required', value: String(input.heavyRequired) },
    ],
    table: { headers: ['job', 'result', 'required?', 'verdict', 'reason'], rows },
    artifacts: [],
  })
}


export function requireJobs(input) {
  const errors = []
  const lines = []
  const rows = []
  const fail = (message) => {
    errors.push(message)
    lines.push(`::error::${message}`)
  }
  const addRow = (job, result, required, verdict, reason) => {
    const requiredLabel = typeof required === 'string' ? required : required ? 'required' : 'optional'
    rows.push({ job, result: result ?? 'missing', required: requiredLabel, verdict, reason })
  }
  const invalidResult = (name, result) => {
    const invalid = resultOf(name, result)
    if (invalid !== null) return invalid
    return `${name} is ${String(result)}`
  }
  const expect = (name, result, required) => {
    if (result === 'success') {
      lines.push(`ok   ${name}`)
      addRow(name, result, required, '✅', 'success')
      return
    }
    if (result === 'skipped' && !required) {
      lines.push(`skip ${name} (not required)`)
      addRow(name, result, required, '✅', 'skipped (not required)')
      return
    }
    if (result === 'skipped') {
      const hint = name === 'heavy' ? ' — add the heavy label (same-repository PRs only)' : ''
      fail(`${name}: required but skipped${hint}`)
      addRow(name, result, required, '❌', 'required but skipped')
      return
    }
    const message = invalidResult(name, result)
    fail(message)
    addRow(name, result, required, '❌', message)
  }

  if (input.scope !== 'success') {
    const scopeMessage = input.scope === 'skipped'
      ? 'scope: required but skipped'
      : (resultOf('scope', input.scope) ?? `scope is ${String(input.scope)}`)
    fail(scopeMessage)
    addRow('scope', input.scope, true, '❌', input.scope === 'skipped' ? 'required but skipped' : scopeMessage)
    for (const [job, result] of [['static', input.static], ['unit', input.unit], ['heavy', input.heavy]]) {
      addRow(job, result, 'unknown', '—', 'not evaluated (scope failed)')
    }
    lines.push('not evaluated (scope failed): static, unit, heavy')
    return { ok: false, errors, lines, rows }
  }
  const docsOnly = isTrue(input.docsOnly)
  expect('scope', input.scope, true)
  expect('static', input.static, true)
  expect('unit', input.unit, !docsOnly)
  if (!HEAVY_REQUIREMENTS.has(input.heavyRequired)) {
    const message = `heavy requirement is ${String(input.heavyRequired)}, expected required or skip`
    fail(message)
    addRow('heavy', input.heavy, true, '❌', message)
  } else {
    expect('heavy', input.heavy, input.heavyRequired === 'required')
  }
  return { ok: errors.length === 0, errors, lines, rows }
}

/**
 * Run the CLI and map the verdict to an exit code.
 *
 * @param {string[]} args CLI arguments.
 * @param {Record<string, string | undefined>} [env] Injectable environment.
 * @returns {number} Zero when every needed job is satisfied, one otherwise.
 */
function parseRequireJobsArgs(args) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      scope: { type: 'string' },
      static: { type: 'string' },
      unit: { type: 'string' },
      heavy: { type: 'string' },
      'docs-only': { type: 'string' },
      'heavy-required': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
  })
  return values
}

function valueOr(values, key, env, envName) {
  return values[key] ?? env[envName]
}

function requireJobsInput(values, env) {
  return {
    scope: valueOr(values, 'scope', env, 'SCOPE'),
    static: valueOr(values, 'static', env, 'STATIC'),
    unit: valueOr(values, 'unit', env, 'UNIT'),
    heavy: valueOr(values, 'heavy', env, 'HEAVY'),
    docsOnly: valueOr(values, 'docs-only', env, 'DOCS_ONLY'),
    heavyRequired: valueOr(values, 'heavy-required', env, 'HEAVY_REQUIRED'),
  }
}

export function runRequireJobs(args = [], env = process.env) {
  const values = parseRequireJobsArgs(args)
  if (values.help) {
    console.log('usage: node scripts/ci/require-jobs.mjs (reads SCOPE STATIC UNIT HEAVY DOCS_ONLY HEAVY_REQUIRED)')
    return 0
  }
  const input = requireJobsInput(values, env)
  const verdict = requireJobs(input)
  for (const line of verdict.lines) console.log(line)
  writeJobSummary(renderPrGateSummary({
    input,
    verdict,
    event: env.GITHUB_EVENT_NAME ?? 'local',
    base: env.BASE_SHA ?? null,
    head: env.HEAD_SHA ?? env.GITHUB_SHA ?? null,
  }), { environment: env })
  return verdict.ok ? 0 : 1
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = runRequireJobs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`require-jobs: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 2
  }
}
