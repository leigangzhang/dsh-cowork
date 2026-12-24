#!/usr/bin/env node
/**
 * Re-add the `recheck` label to every open, non-draft PR after main advances.
 *
 * A label event starts a fresh CI run on the current merge commit. Removing and
 * re-adding the label is required because adding a label that is already present
 * is a no-op; the token must be a PAT (`GH_TOKEN`, from `RECHECK_LABEL_TOKEN`),
 * because labels written by the workflow's `GITHUB_TOKEN` start no workflow.
 *
 * Usage:
 *   GH_TOKEN=<pat> GITHUB_REPOSITORY=owner/repo node scripts/ci/base-recheck.mjs --label recheck
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { renderJobSummary, shortSha, writeJobSummary } from '../lib/job-summary.mjs'

/** Shared GitHub API headers. */
function headers(token, body) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
  }
}

/**
 * Call one GitHub API path, returning the parsed JSON body.
 *
 * The label DELETE treats 404 as the label already being absent; every other
 * non-2xx response throws with the path and status so a failure is visible.
 *
 * @param {{ token: string, apiUrl: string, path: string, method?: string,
 *   body?: object, allowNotFound?: boolean, fetchImpl?: typeof fetch }} input Request.
 * @returns {Promise<any>} Parsed JSON response, or null for an allowed 404.
 */
export async function githubRequest(input) {
  const fetchImpl = input.fetchImpl ?? fetch
  const method = input.method ?? 'GET'
  const response = await fetchImpl(`${input.apiUrl}${input.path}`, {
    method,
    headers: headers(input.token, input.body),
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  })
  if (input.allowNotFound === true && response.status === 404) return null
  if (!response.ok) {
    const detail = await response.text()
    throw new Error(`GitHub API ${method} ${input.path} failed (${String(response.status)}): ${detail}`)
  }
  if (response.status === 204) return null
  return response.json()
}

/**
 * List every open PR, following pages of 100 until a short page arrives.
 *
 * @param {{ token: string, repository: string, apiUrl: string, fetchImpl?: typeof fetch }} input Request context.
 * @returns {Promise<Array<{ number: number, title?: string, draft: boolean }>>} Open pull requests.
 */
export async function listOpenPulls(input) {
  const pulls = []
  for (let page = 1; ; page += 1) {
    const pageItems = await githubRequest({
      ...input,
      path: `/repos/${input.repository}/pulls?state=open&per_page=100&page=${String(page)}`,
    })
    if (!Array.isArray(pageItems)) throw new Error('GitHub API returned a non-array pull request page')
    pulls.push(...pageItems)
    if (pageItems.length < 100) return pulls
  }
}

/**
 * Remove and re-add one label on every open, non-draft PR.
 *
 * @param {{ token: string, repository: string, apiUrl: string, label: string,
 *   fetchImpl?: typeof fetch }} input Request context.
 * @returns {Promise<{ label: string, relabeled: number[], skippedDrafts: number[] }>} PR numbers.
 */
export async function relabelOpenPulls({ token, repository, apiUrl, label, fetchImpl }) {
  const pulls = await listOpenPulls({ token, repository, apiUrl, fetchImpl })
  const relabeled = []
  const skippedDrafts = []
  const entries = []
  const failures = []
  for (const pull of pulls) {
    const title = typeof pull.title === 'string' ? pull.title : ''
    if (pull.draft === true) {
      skippedDrafts.push(pull.number)
      entries.push({ number: pull.number, title, draft: true, action: 'skipped-draft', reason: 'draft PR skipped' })
      continue
    }
    const labelPath = `/repos/${repository}/issues/${String(pull.number)}/labels/${encodeURIComponent(label)}`
    try {
      const removed = await githubRequest({ token, apiUrl, fetchImpl, path: labelPath, method: 'DELETE', allowNotFound: true })
      await githubRequest({
        token,
        apiUrl,
        fetchImpl,
        path: `/repos/${repository}/issues/${String(pull.number)}/labels`,
        method: 'POST',
        body: { labels: [label] },
      })
      relabeled.push(pull.number)
      entries.push({
        number: pull.number,
        title,
        draft: false,
        action: 'relabeled',
        reason: `${removed === null ? 'label absent' : 'label removed'}, label re-added`,
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      failures.push(reason)
      entries.push({ number: pull.number, title, draft: false, action: 'failed', reason })
    }
  }
  const outcome = { label, relabeled, skippedDrafts, pulls: entries, failures }
  if (failures.length > 0) {
    const error = new Error(failures.join('; '))
    error.outcome = outcome
    throw error
  }
  return outcome
}

/**
 * Parse the CLI options.
 *
 * @param {string[]} args CLI arguments.
 * @returns {{ label: string }} Parsed options.
 */
export function parseBaseRecheckOptions(args) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      label: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
  })
  if (values.help) return { label: '' }
  if (values.label === undefined || values.label.trim() === '') throw new Error('missing required --label <name>')
  return { label: values.label.trim() }
}

/**
 * Summary for the `base-recheck` job.
 *
 * @param {{label: string, outcome: {pulls?: object[], relabeled?: number[], skippedDrafts?: number[]}|null,
 *   failures?: string[], event?: string, base?: string|null, head?: string|null}} input Relabel outcome.
 * @returns {string} Summary Markdown.
 */
export function renderBaseRecheckSummary({ label, outcome, failures = [], event = 'local', base = null, head = null }) {
  const entries = Array.isArray(outcome?.pulls) ? outcome.pulls : []
  const results = entries.map((entry) => ({
    check: `#${String(entry.number)} ${entry.title ?? '(untitled)'}`,
    result: entry.action,
    time: '-',
    reason: entry.reason ?? '-',
  }))
  const failedEntries = entries.filter((entry) => entry.action === 'failed')
  const relabeled = entries.filter((entry) => entry.action === 'relabeled').length
  const drafts = entries.filter((entry) => entry.action === 'skipped-draft').length
  const ok = failures.length === 0 && failedEntries.length === 0
  return renderJobSummary({
    title: 'Invalidate stale PR verdicts',
    status: ok ? 'passed' : 'failed',
    conclusion: ok
      ? `processed ${String(entries.length)} PR(s): relabeled ${String(relabeled)}, skipped ${String(drafts)} draft(s)`
      : `${String(failures.length + failedEntries.length)} failure(s): ${[...failures, ...failedEntries.map((entry) => entry.reason)].join('; ')}`,
    inputs: [
      { label: 'event', value: event },
      { label: 'base', value: shortSha(base) },
      { label: 'head', value: shortSha(head) },
      { label: 'label', value: label },
    ],
    results,
    artifacts: [],
  })
}


function requiredEnv(name) {
  const value = process.env[name]
  if (value === undefined || value === '') throw new Error(`${name} is not set`)
  return value
}

/**
 * Render the bounded base-recheck log line: counts plus the first five PRs.
 *
 * @param {{label: string, pulls?: object[], relabeled?: number[], skippedDrafts?: number[]}} outcome Relabel outcome.
 * @returns {string} One-line log summary.
 */
function arrayLength(value) {
  return Array.isArray(value) ? value.length : 0
}

function pullPreview(entries) {
  const preview = entries.slice(0, 5).map((entry) => `#${String(entry.number)} ${entry.title || '(untitled)'} ${String(entry.action)}`)
  if (preview.length === 0) return ''
  const more = entries.length > preview.length ? `; ${String(entries.length - preview.length)} more` : ''
  return `: ${preview.join('; ')}${more}`
}

export function formatBaseRecheckLog(outcome) {
  const entries = Array.isArray(outcome?.pulls) ? outcome.pulls : []
  return `base-recheck: label ${String(outcome?.label ?? '')}; relabeled ${String(arrayLength(outcome?.relabeled))}; `
    + `skipped ${String(arrayLength(outcome?.skippedDrafts))} draft(s); total ${String(entries.length)} PR(s)${pullPreview(entries)}`
}

function writeBaseRecheckSummary({ label, outcome, failures = [] }) {
  const env = process.env
  writeJobSummary(renderBaseRecheckSummary({
    label,
    outcome,
    failures,
    event: env.EVENT_NAME ?? env.GITHUB_EVENT_NAME ?? 'local',
    base: env.BASE_SHA ?? null,
    head: env.HEAD_SHA ?? env.GITHUB_SHA ?? null,
  }), { environment: env })
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  let label = ''
  try {
    const options = parseBaseRecheckOptions(process.argv.slice(2))
    label = options.label
    if (label !== '') {
      const token = requiredEnv('GH_TOKEN')
      const repository = requiredEnv('GITHUB_REPOSITORY')
      const apiUrl = process.env.GITHUB_API_URL ?? 'https://api.github.com'
      const outcome = await relabelOpenPulls({ token, repository, apiUrl, label })
      process.stdout.write(`${formatBaseRecheckLog(outcome)}\n`)
      writeBaseRecheckSummary({ label, outcome })
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const outcome = error?.outcome ?? null
    const failures = outcome === null ? [message] : []
    if (label !== '') writeBaseRecheckSummary({ label, outcome, failures })
    process.stderr.write(`base-recheck: ${message}\n`)
    process.exitCode = 1
  }
}
