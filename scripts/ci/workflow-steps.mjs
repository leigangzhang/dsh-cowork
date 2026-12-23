/**
 * Read step id -> display name maps from the workflow YAML itself.
 *
 * Nightly summaries and issues name failed steps from GitHub's `steps`
 * context, which only lists steps that declare an `id`. The workflow file is
 * the single home for those ids and names; this parser reads the steps block of
 * one job and returns the mapping, so no script or inline fallback keeps a
 * second hand-written list.
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

/** Strip matching single or double quotes from one YAML scalar. */
function unquote(value) {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/** The lines of one top-level job block. */
function jobLines(source, job) {
  const lines = source.split('\n')
  const start = lines.findIndex((line) => line === `  ${job}:`)
  if (start < 0) return []
  const end = lines.findIndex((line, index) => index > start && /^ {2}[A-Za-z0-9_-]+:$/u.test(line))
  return lines.slice(start, end === -1 ? lines.length : end)
}

/** Split the step list lines into one line array per `- ` entry. */
function stepEntriesOf(lines) {
  const entries = []
  let current = null
  for (const line of lines) {
    if (/^ {0,4}\S/u.test(line)) break
    if (/^ {6}- /u.test(line)) {
      current = [line]
      entries.push(current)
    } else if (current !== null) {
      current.push(line)
    }
  }
  return entries
}

/** The id/name pair of one step entry, or null when the step has no id or name. */
function stepLabelOf(entry) {
  const block = entry.join('\n')
  const id = /^ {8}id:\s*(\S+)\s*$/mu.exec(block)?.[1]
  const name = /^ {6}- name:\s*(.+?)\s*$/mu.exec(block)?.[1] ?? /^ {8}name:\s*(.+?)\s*$/mu.exec(block)?.[1]
  return id === undefined || name === undefined ? null : [id, unquote(name)]
}

/** Parse step id -> name for steps inside one job's `steps:` block. */
export function parseWorkflowStepLabels(source, job) {
  const lines = jobLines(source, job)
  const stepsAt = lines.findIndex((line) => line === '    steps:')
  if (stepsAt < 0) return {}
  const pairs = stepEntriesOf(lines.slice(stepsAt + 1)).map(stepLabelOf).filter((pair) => pair !== null)
  return Object.fromEntries(pairs)
}

/**
 * Step id -> display name labels for one workflow job.
 *
 * @param {{workflow: string, job: string, root?: string}} input Workflow file name, job id, and optional repo root.
 * @returns {Record<string, string>} Labels, or an empty map when the workflow file/job is absent.
 */
export function workflowStepLabels({ workflow, job, root = REPO_ROOT }) {
  let source
  try {
    source = readFileSync(join(root, '.github', 'workflows', workflow), 'utf8')
  } catch {
    return {}
  }
  return parseWorkflowStepLabels(source, job)
}

/**
 * Step labels for one nightly workflow job.
 *
 * @param {string} workflow Workflow file name under `.github/workflows/`.
 * @param {string} job Job id.
 * @param {string} [root] Optional repository root.
 * @returns {Record<string, string>} Labels.
 */
export function nightlyWorkflowStepLabels(workflow, job, root) {
  return workflowStepLabels({ workflow, job, root })
}
