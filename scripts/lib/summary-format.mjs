/**
 * Generic job-summary Markdown format, fragments, and writer.
 *
 * Workflow-specific renderers live beside the workflow code; this module only
 * knows the shared heading/verdict/Inputs/Results/details/Artifacts layout, the
 * JSON summary fragment format, and the 1 MiB writer.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { durableWrite, EVIDENCE_PATH, outputPath } from './build-record.mjs'

/** Ceiling for one job summary file. */
export const MAX_SUMMARY_BYTES = 1024 * 1024

const STATUS_LABEL = Object.freeze({
  passed: '✅ passed',
  failed: '❌ failed',
  degraded: '⚠️ degraded',
})


/**
 * Write a structured summary fragment for a multi-step job.
 *
 * Intermediate steps write fragments to the directory named by
 * `DSH_SUMMARY_DIR`; the job's final step aggregates them into one summary.
 *
 * @param {string} name Fragment file name (without `.json`).
 * @param {object} fragment Structured summary data.
 * @param {{environment?: Record<string, string|undefined>}} [options] Environment with the fragment directory.
 * @returns {boolean} True when a fragment was written.
 */
export function writeSummaryFragment(name, fragment, { environment = process.env } = {}) {
  const directory = environment.DSH_SUMMARY_DIR
  if (typeof directory !== 'string' || directory === '') return false
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(name)) throw new Error('invalid summary fragment name')
  const target = join(directory, name + '.json')
  const options = { internal: true, reserved: [join(process.cwd(), EVIDENCE_PATH)] }
  outputPath(process.cwd(), target, options)
  mkdirSync(directory, { recursive: true })
  durableWrite(outputPath(process.cwd(), target, options), JSON.stringify(fragment, null, 2) + '\n')
  return true
}

function parseFragment(path, job) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && parsed.job === job ? parsed : null
  } catch {
    // A half-written fragment is not evidence; the aggregator ignores it.
    return null
  }
}

/**
 * Read the fragments recorded for one job.
 *
 * @param {string} job Job id stored in each fragment.
 * @param {{dir?: string|null, environment?: Record<string, string|undefined>}} [options] Fragment directory.
 * @returns {object[]} Parsed fragments in deterministic file-name order.
 */
export function readJobFragments(job, { dir = null, environment = process.env } = {}) {
  const directory = dir ?? environment.DSH_SUMMARY_DIR
  if (typeof directory !== 'string' || directory === '' || !existsSync(directory)) return []
  return readdirSync(directory)
    .filter((entry) => entry.endsWith('.json'))
    .sort()
    .map((name) => parseFragment(join(directory, name), job))
    .filter((fragment) => fragment !== null)
}


/** The first eight hex characters of a commit-ish string, or `-`. */
export function shortSha(value) {
  const text = String(value ?? '').trim()
  if (text === '') return '-'
  return /^[0-9a-f]{7,64}$/iu.test(text) ? text.slice(0, 8) : text
}

/** Format a millisecond duration for a summary cell. */
export function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '-'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`
}

export function singleLine(value) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim()
}

function escapeCell(value) {
  return singleLine(value).replaceAll('|', '\\|')
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

export function renderTable(headers, rows) {
  const lines = [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
  ]
  for (const row of rows) lines.push(`| ${row.map(escapeCell).join(' | ')} |`)
  return lines.join('\n')
}

function sliceUtf8(text, maxBytes) {
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= maxBytes) return text
  let end = Math.max(0, maxBytes)
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1
  return buffer.subarray(0, end).toString('utf8')
}

/**
 * Truncate a summary to a byte ceiling, appending a visible truncation note.
 *
 * @param {string} content Summary Markdown.
 * @param {number} [maxBytes] Byte ceiling.
 * @returns {string} Content within the ceiling.
 */
export function truncateJobSummary(content, maxBytes = MAX_SUMMARY_BYTES) {
  const originalBytes = Buffer.byteLength(content, 'utf8')
  if (originalBytes <= maxBytes) return content
  const limit = maxBytes === MAX_SUMMARY_BYTES ? '1 MiB' : `${String(maxBytes)} bytes`
  const note = `\n\n> ⚠️ Summary truncated at ${limit} (original ${String(originalBytes)} bytes); see the job log for full details.\n`
  const room = maxBytes - Buffer.byteLength(note, 'utf8')
  if (room <= 0) return sliceUtf8(note.trimStart(), maxBytes)
  return `${sliceUtf8(content, room).trimEnd()}${note}`
}


function renderInputSection(inputs) {
  const items = inputs.length === 0 ? ['- none'] : inputs.map((input) => `- ${singleLine(input.label)}: ${singleLine(input.value)}`)
  return ['### Inputs', '', ...items, '']
}

function renderResultsSection(results, table) {
  if (table !== null) {
    if (!Array.isArray(table.headers) || !Array.isArray(table.rows)) throw new Error('job summary table needs headers and rows')
    return ['### Results', '', renderTable(table.headers, table.rows), '']
  }
  return ['### Results', '', renderTable(
    ['check', 'result', 'time', 'reason'],
    results.map((row) => [row.check, row.result, row.time ?? '-', row.reason ?? '-']),
  ), '']
}

function renderDetailSection(details) {
  const lines = []
  for (const detail of details) {
    lines.push(`<details><summary>${escapeHtml(detail.summary)}</summary>`, '', String(detail.content ?? '').trimEnd(), '', '</details>', '')
  }
  return lines
}

function renderArtifactSection(artifacts) {
  const items = artifacts.length === 0 ? ['- none'] : artifacts.map((artifact) => `- \`${singleLine(artifact)}\``)
  return ['### Artifacts', '', ...items, '']
}

/**
 * Render one job summary document.
 *
 * @param {{title: string, status: 'passed'|'failed'|'degraded', conclusion: string,
 *   inputs?: Array<{label: string, value: unknown}>,
 *   results?: Array<{check: string, result: string, time?: string, reason?: string}>,
 *   table?: {headers: string[], rows: Array<Array<unknown>>}|null,
 *   details?: Array<{summary: string, content: string}>,
 *   artifacts?: string[]}} input Summary model.
 * @returns {string} Markdown document.
 */
export function renderJobSummary({
  title,
  status,
  conclusion,
  inputs = [],
  results = [],
  table = null,
  details = [],
  artifacts = [],
}) {
  if (typeof title !== 'string' || title.trim() === '') throw new Error('job summary needs a title')
  if (STATUS_LABEL[status] === undefined) throw new Error(`job summary status must be passed, failed, or degraded, got ${JSON.stringify(status)}`)
  return [
    `## ${title}`,
    '',
    `${STATUS_LABEL[status]} — ${singleLine(conclusion)}`,
    '',
    ...renderInputSection(inputs),
    ...renderResultsSection(results, table),
    ...renderDetailSection(details),
    ...renderArtifactSection(artifacts),
  ].join('\n')
}

/**
 * Append one summary document to `$GITHUB_STEP_SUMMARY`, if configured.
 *
 * Existing content is preserved. The combined file is capped at `maxBytes`; a
 * file without a configured path is skipped silently.
 *
 * @param {string} content Rendered summary Markdown.
 * @param {{environment?: Record<string, string|undefined>, path?: string|null,
 *   maxBytes?: number, writeFile?: typeof writeFileSync, readFile?: typeof readFileSync,
 *   exists?: typeof existsSync}} [options] Target and injectable filesystem seams.
 * @returns {boolean} True when a file was written, false when skipped.
 */
export function writeJobSummary(content, {
  environment = process.env,
  path = null,
  maxBytes = MAX_SUMMARY_BYTES,
  writeFile = writeFileSync,
  readFile = readFileSync,
  exists = existsSync,
} = {}) {
  const target = path ?? environment.GITHUB_STEP_SUMMARY
  if (typeof target !== 'string' || target === '') return false
  let existing = ''
  if (exists(target)) existing = readFile(target, 'utf8')
  const separator = existing === '' || existing.endsWith('\n') ? '' : '\n'
  writeFile(target, truncateJobSummary(`${existing}${separator}${content}`, maxBytes))
  return true
}

export function detailsBlock(summary, content) {
  if (typeof content !== 'string' || content.trim() === '') return null
  return { summary, content }
}
