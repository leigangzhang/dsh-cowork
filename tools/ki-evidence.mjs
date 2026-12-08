/**
 * The `ki-evidence` gate: a closed known issue must point at committed
 * evidence.
 *
 * `docs/KNOWN_ISSUES.md` is the only list of open leftovers. When a row says it
 * is closed, the reader must be able to check the closure: either a Markdown
 * link to a file that exists and is tracked by git, or a CI run id that can be
 * looked up. A link to an untracked or missing file is self-report, not
 * evidence, and is exactly the failure this gate exists for.
 *
 * The module is pure: callers supply the document text, the path probe, and the
 * tracked-path probe.
 */

import { posix } from 'node:path'

/** The row state that means the issue is closed. */
const CLOSED_MARKER = /(?:已解决|已修复|已修|已关闭|关闭|resolved|fixed)/iu

/** A row that only moved into a plan is not closed. */
const TRANSFERRED_MARKER = /已转计划/iu

/** The status column header. */
const STATUS_HEADER = '归属与状态'

/** A CI run id citation: `gh run view 12345`, `actions/runs/12345`, `运行 id 12345`. */
const RUN_ID = /(?:gh run (?:view|watch|list)|actions\/runs\/|运行\s*id\s*[：:]?)\s*#?(\d{5,})/iu

/** A Markdown link, capturing its target. */
const LINK = /\[[^\]]*\]\(([^)]+)\)/gu

/**
 * Problems in the known-issue closure rows.
 *
 * @param {object} input Gate inputs.
 * @param {string} input.text `docs/KNOWN_ISSUES.md` text.
 * @param {string} input.path Repo-relative path of the document, for messages.
 * @param {(rel: string) => boolean} input.fileExists Probe for an existing regular file.
 * @param {(rel: string) => boolean} input.isTracked Probe for a git-tracked path.
 * @returns {string[]} One problem per closed row with no committed evidence.
 */
export function kiEvidenceProblems(input) {
  const rows = tableRows(input.text)
  if (rows.problem !== undefined) return [rows.problem]
  const problems = []
  for (const row of rows.rows) {
    if (!row.closed) continue
    const evidence = evidenceStatus(row, input)
    if (!evidence.ok) problems.push(...evidence.problems)
  }
  return problems
}

/**
 * Parse the document table, reporting a missing header or status column.
 *
 * @param {string} text Document text.
 * @returns {{rows: Array<{id: string, line: number, cells: string[], closed: boolean}>, problem?: string}} Parsed rows.
 */
export function tableRows(text) {
  const lines = text.split('\n')
  let statusIndex = -1
  const rows = []
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith('|')) continue
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim())
    if (statusIndex === -1) {
      statusIndex = cells.indexOf(STATUS_HEADER)
      if (statusIndex === -1 && cells.includes('id')) {
        return { rows: [], problem: `known issues: the table header has no "${STATUS_HEADER}" column` }
      }
      continue
    }
    if (!/^KI-\d+$/u.test(cells[0] ?? '')) continue
    const status = cells[statusIndex] ?? ''
    rows.push({
      id: cells[0],
      line: index + 1,
      cells,
      closed: CLOSED_MARKER.test(status) && !TRANSFERRED_MARKER.test(status),
    })
  }
  if (statusIndex === -1) return { rows: [], problem: `known issues: no table header with "${STATUS_HEADER}"` }
  return { rows }
}

/**
 * Whether one closed row carries committed evidence or a run id.
 *
 * @param {{id: string, line: number, cells: string[]}} row Parsed row.
 * @param {{path: string, fileExists: (rel: string) => boolean, isTracked: (rel: string) => boolean}} input Document path and probes.
 * @returns {{ok: boolean, problems: string[]}} Verdict and failure messages.
 */
function evidenceStatus(row, input) {
  const line = `${input.path}:${String(row.line)}`
  const text = row.cells.join(' | ')
  if (RUN_ID.test(text)) return { ok: true, problems: [] }
  const local = localTargets(text)
  if (local.some((rel) => input.fileExists(rel) && input.isTracked(rel))) return { ok: true, problems: [] }
  const problems = [`${line}: closed ${row.id} has no committed evidence link or run id`]
  for (const rel of local) {
    if (!input.fileExists(rel)) problems.push(`${line}: ${row.id} links a missing file (${rel})`)
    else problems.push(`${line}: ${row.id} links an untracked file (${rel}); commit the evidence or cite a run id`)
  }
  return { ok: false, problems }
}

/**
 * Local link targets in one row, resolved against `docs/KNOWN_ISSUES.md`.
 *
 * @param {string} text Row text.
 * @returns {string[]} Repo-relative targets.
 */
function localTargets(text) {
  const targets = []
  for (const match of text.matchAll(LINK)) {
    let raw = match[1].trim()
    if (raw.startsWith('<') && raw.endsWith('>')) raw = raw.slice(1, -1)
    else raw = raw.split(/\s+/u)[0]
    const path = raw.split('#')[0].split('?')[0]
    if (path === '' || /^[a-z][a-z0-9+.-]*:/iu.test(path) || path.startsWith('/')) continue
    let decoded = path
    try {
      decoded = decodeURIComponent(path)
    } catch {
      // Keep the raw path; the file probe will report it missing.
    }
    targets.push(posix.normalize(`docs/${decoded}`))
  }
  return targets
}
