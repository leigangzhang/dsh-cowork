/**
 * Machine-environment metadata for heavy job summaries.
 *
 * Every field is read independently so an unavailable binary, package, or
 * baseline directory becomes an explicit unknown with its reason instead of
 * failing the summary or looking like a normal value.
 */
import { join } from 'node:path'
import { dshVersion } from '../evidence/evidence-compose.mjs'
import { readPlaywrightVersion } from '../lanes/ui-capture.mjs'
import { summarizeVisualBaselines } from './heavy-visual-baselines.mjs'
import { resolveDshBinary } from './runner-paths.mjs'

/** Label shown when one environment item cannot be read. */
export const UNKNOWN_VALUE = '未知'

/** The environment rows rendered by heavy summaries, in display order. */
const ENVIRONMENT_ROWS = Object.freeze([
  ['runner', 'runner'],
  ['repository', 'repository'],
  ['node', 'Node'],
  ['dsh', 'DSH'],
  ['playwright', 'Playwright'],
  ['visualBaselines', 'visual baselines'],
])

function requireText(value, reason) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') throw new Error(reason)
  return text
}

/** Run one reader and turn a failure into an explicit unknown item. */
function capture(operation) {
  try {
    return { value: operation(), reason: null }
  } catch (error) {
    return { value: null, reason: error instanceof Error ? error.message : String(error) }
  }
}

function visualText(workspace) {
  const summary = summarizeVisualBaselines(join(workspace, 'tests', 'visual', '__screenshots__'))
  return `${String(summary.count)} files; sha256 ${summary.hash}`
}

function defaultReadDsh(environment) {
  const resolved = resolveDshBinary({ environment })
  return dshVersion({ ...environment, DSH_BIN_LATEST: resolved.value })
}

function repositoryText(environment) {
  const path = requireText(
    environment.LOCAL_REPO,
    'LOCAL_REPO is not set (checkout resolves DSH_COWORK_LOCAL_REPO_PATH or HEAVY_REPO_PATH)',
  )
  const source = requireText(
    environment.LOCAL_REPO_SOURCE,
    'LOCAL_REPO_SOURCE is not set (checkout records DSH_COWORK_LOCAL_REPO_PATH or HEAVY_REPO_PATH)',
  )
  return `${path}（来源：${source}）`
}

/**
 * Collect the summary environment of one heavy runner.
 *
 * @param {{environment?: NodeJS.ProcessEnv, workspace?: string, nodeVersion?: string,
 *   readDsh?: (environment: NodeJS.ProcessEnv) => string, readPlaywright?: (root: string) => string,
 *   readVisual?: (workspace: string) => string}} [input] Readers and paths.
 * @returns {Record<string, {value: string|null, reason: string|null}>} Items.
 */
export function collectHeavyEnvironment({
  environment = process.env,
  workspace = process.cwd(),
  nodeVersion = process.version,
  readDsh = defaultReadDsh,
  readPlaywright = readPlaywrightVersion,
  readVisual = visualText,
} = {}) {
  return {
    runner: capture(() => requireText(environment.RUNNER_NAME, 'RUNNER_NAME is not set')),
    repository: capture(() => repositoryText(environment)),
    node: capture(() => requireText(nodeVersion, 'process.version is empty')),
    dsh: capture(() => requireText(readDsh(environment), 'DSH version is empty')),
    playwright: capture(() => requireText(readPlaywright(workspace), 'Playwright version is empty')),
    visualBaselines: capture(() => requireText(readVisual(workspace), 'visual baselines summary is empty')),
  }
}

/**
 * Render environment items as job-summary input rows.
 *
 * @param {Record<string, {value?: string|null, reason?: string|null}>|null|undefined} environment Collected items.
 * @returns {{label: string, value: string}[]} Input rows.
 */
export function environmentInputs(environment) {
  return ENVIRONMENT_ROWS.map(([key, label]) => {
    const item = environment?.[key]
    const value = item?.value ?? null
    if (value !== null) return { label, value }
    const reason = item?.reason ?? 'environment metadata was not collected'
    return { label, value: `${UNKNOWN_VALUE}（${reason}）` }
  })
}
