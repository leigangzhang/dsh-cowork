#!/usr/bin/env node
/**
 * Classify the outgoing PR paths so CI can choose the smallest hosted lane.
 *
 * A docs-only change is a change to `docs/` or the repository README. The
 * classification is deliberately narrow: agent rules, workflows, scripts, and
 * tests still take the full source lane. The result controls test selection,
 * not review; a documentation change may still describe a current behavior and
 * must be reviewed like any other change.
 *
 * A core-only change stays inside the domain/store layers and their tests, plus
 * documentation and agent records. It may skip the heavy lane because it cannot
 * reach host wiring (`src/app`, `src/client`, `src/dev`, `src/panel`,
 * `src/platform`, `src/tools`, `src/index.ts`) or a manifest that assembles a
 * host. Any change to `package.json`, `package-lock.json`, or
 * `cordis.patch.yml` leaves the tier even when every other path is allowed.
 * Docs-only remains a separate, narrower category with the same heavy exemption.
 *
 * The same command decides whether the heavy job is required and whether it
 * should run: docs-only always skips it; core-only skips it unless the PR carries
 * the `heavy` label; a run happens only for same-repository PRs when the label is
 * present or `HEAVY_AUTO` is not false on an `agent/**` head branch.
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

/**
 * Return whether one repository-relative path belongs to the docs-only lane.
 *
 * @param {string} path Repository-relative path using `/` separators.
 * @returns {boolean} True for `docs/**` and the repository README.
 */
export function isDocsOnlyPath(path) {
  return path === 'README.md' || path.startsWith('docs/')
}

/** Directory prefixes a core-only change may touch. */
const CORE_ONLY_PREFIXES = Object.freeze([
  'src/domains/',
  'src/store/',
  'tests/domains/',
  'tests/store/',
  'docs/',
  '.agents/',
])

/** Whole-file paths a core-only change may touch. */
const CORE_ONLY_FILES = new Set(['README.md'])

/** Host assembly inputs: any change leaves the core tier. */
const CORE_ONLY_RESERVED = new Set(['package.json', 'package-lock.json', 'cordis.patch.yml'])

/**
 * Return whether one repository-relative path belongs to the core-only tier.
 *
 * @param {string} path Repository-relative path using `/` separators.
 * @returns {boolean} True for the allowed core prefixes and files.
 */
export function isCoreOnlyPath(path) {
  if (CORE_ONLY_RESERVED.has(path)) return false
  return CORE_ONLY_FILES.has(path) || CORE_ONLY_PREFIXES.some((prefix) => path.startsWith(prefix))
}

/**
 * Classify a list of repository-relative changed paths.
 *
 * Empty input is not docs-only or core-only: a PR with no changed paths has
 * nothing that can justify skipping the source or heavy lane.
 *
 * @param {string[]} paths Repository-relative paths.
 * @returns {{ docsOnly: boolean, coreOnly: boolean, paths: string[] }} Stable classification.
 */
export function classifyPaths(paths) {
  const normalized = [...new Set(paths.map((path) => String(path).trim()).filter((path) => path !== ''))]
  return {
    docsOnly: normalized.length > 0 && normalized.every(isDocsOnlyPath),
    coreOnly: normalized.length > 0 && normalized.every(isCoreOnlyPath),
    paths: normalized,
  }
}

/** Whether a workflow boolean input is true. */
function isTrue(value) {
  if (value === true) return true
  if (value === false) return false
  return String(value ?? '').trim().toLowerCase() === 'true'
}

/** Whether heavy automation is enabled; only an explicit false turns it off. */
function autoEnabled(value) {
  if (value === false) return false
  return String(value ?? '').trim().toLowerCase() !== 'false'
}

/**
 * Decide the scope-owned heavy outputs for one event.
 *
 * `eventName` is the GitHub event name. Only `pull_request` can require a heavy
 * run; a `push` (base recheck) always skips it. `heavy` is `required` or `skip`;
 * `heavy_run` is true only for a same-repository PR that still requires heavy
 * and either carries the `heavy` label or is an `agent/**` branch with
 * automation enabled.
 *
 * @param {{ eventName?: string, docsOnly?: boolean, coreOnly?: boolean,
 *   headRef?: string, sameRepo?: boolean | string, heavyAuto?: boolean | string,
 *   heavyLabel?: boolean | string }} input Event, classification, and PR facts.
 * @returns {{ heavy: 'required' | 'skip', heavyRun: boolean }} Scope decision.
 */
function requiresHeavy(input, heavyLabel) {
  if (input.eventName !== 'pull_request') return false
  if (input.docsOnly === true) return false
  if (input.coreOnly === true && !heavyLabel) return false
  return true
}

function autoRuns(input) {
  return autoEnabled(input.heavyAuto) && String(input.headRef ?? '').startsWith('agent/')
}

function shouldRunHeavy(input, heavyLabel) {
  if (!isTrue(input.sameRepo)) return false
  return heavyLabel || autoRuns(input)
}

export function decideHeavy(input) {
  const heavyLabel = isTrue(input.heavyLabel)
  const heavy = requiresHeavy(input, heavyLabel) ? 'required' : 'skip'
  return { heavy, heavyRun: heavy === 'required' && shouldRunHeavy(input, heavyLabel) }
}

/**
 * Read changed paths from `git diff --name-only <base>...<head>`.
 *
 * @param {{ base: string, head?: string, cwd?: string }} input Comparison refs.
 * @returns {string[]} Repository-relative changed paths.
 * @throws {Error} When git exits non-zero or cannot be started.
 */
export function changedPaths({ base, head = 'HEAD', cwd = process.cwd() }) {
  const result = spawnSync('git', ['diff', '--name-only', `${base}...${head}`], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    const detail = String(result.stderr ?? '').trim() || `git exited with status ${String(result.status)}`
    throw new Error(`git diff --name-only ${base}...${head}: ${detail}`)
  }
  return result.stdout.split('\n').filter((path) => path !== '')
}

function parseOptions(args) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      base: { type: 'string' },
      head: { type: 'string', default: 'HEAD' },
      'github-output': { type: 'boolean', default: false },
      'event-name': { type: 'string' },
      'head-ref': { type: 'string' },
      'same-repo': { type: 'string' },
      'heavy-auto': { type: 'string' },
      'heavy-label': { type: 'string' },
    },
    strict: true,
  })
  if (values.base === undefined || values.base.trim() === '') throw new Error('missing required --base <ref>')
  return {
    base: values.base,
    head: values.head,
    githubOutput: values['github-output'],
    flags: {
      eventName: values['event-name'],
      headRef: values['head-ref'],
      sameRepo: values['same-repo'],
      heavyAuto: values['heavy-auto'],
      heavyLabel: values['heavy-label'],
    },
  }
}

/**
 * Run the classifier and optionally publish GitHub Actions step outputs.
 *
 * The heavy inputs come from flags or the workflow's environment variables
 * (`EVENT_NAME`, `HEAD_REF`, `SAME_REPO`, `HEAVY_AUTO`, `HEAVY_LABEL`).
 *
 * @param {string[]} args CLI arguments.
 * @param {{ cwd?: string, outputFile?: string, env?: Record<string, string | undefined> }} [environment]
 *   Injectable seams for tests.
 * @returns {{ docsOnly: boolean, coreOnly: boolean, paths: string[],
 *   heavy: 'required' | 'skip', heavyRun: boolean }} Classification and scope decision.
 */
function flagOr(value, env, name, fallback) {
  if (value !== undefined) return value
  if (env[name] !== undefined) return env[name]
  return fallback
}

function readChangedPaths(options, environment) {
  return classifyPaths(changedPaths({
    base: options.base,
    head: options.head,
    cwd: environment.cwd ?? process.cwd(),
  }))
}

function heavyDecision(result, options, env) {
  return decideHeavy({
    eventName: flagOr(options.flags.eventName, env, 'EVENT_NAME', 'pull_request'),
    docsOnly: result.docsOnly,
    coreOnly: result.coreOnly,
    headRef: flagOr(options.flags.headRef, env, 'HEAD_REF', ''),
    sameRepo: flagOr(options.flags.sameRepo, env, 'SAME_REPO', 'false'),
    heavyAuto: flagOr(options.flags.heavyAuto, env, 'HEAVY_AUTO', ''),
    heavyLabel: flagOr(options.flags.heavyLabel, env, 'HEAVY_LABEL', 'false'),
  })
}

function outputFileFor(environment, env) {
  const outputFile = environment.outputFile ?? env.GITHUB_OUTPUT
  if (outputFile === undefined || outputFile === '') throw new Error('GITHUB_OUTPUT is not set')
  return outputFile
}

function writeClassifierOutput(outputFile, result, decision) {
  appendFileSync(outputFile, [
    `docs_only=${String(result.docsOnly)}`,
    `core_only=${String(result.coreOnly)}`,
    `heavy=${decision.heavy}`,
    `heavy_run=${String(decision.heavyRun)}`,
    '',
  ].join('\n'))
}

function maybeWriteOutput(options, result, decision, environment, env) {
  if (!options.githubOutput) return
  writeClassifierOutput(outputFileFor(environment, env), result, decision)
}

export function runClassifier(args, environment = {}) {
  const options = parseOptions(args)
  const env = environment.env ?? process.env
  const result = readChangedPaths(options, environment)
  const decision = heavyDecision(result, options, env)
  maybeWriteOutput(options, result, decision, environment, env)
  return { ...result, heavy: decision.heavy, heavyRun: decision.heavyRun }
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  try {
    const result = runClassifier(process.argv.slice(2))
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } catch (error) {
    process.stderr.write(`classify-change: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
