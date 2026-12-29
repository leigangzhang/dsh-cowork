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
 * Skill-local scripts under `.agents/skills/<skill>/scripts/` also leave the tier:
 * they can reach the host, so they take the full source lane.
 * Docs-only remains a separate, narrower category with the same heavy exemption.
 *
 * Docs-only always skips heavy. Core-only changes and same-repository PRs
 * targeting `plan/**` skip it unless labeled `heavy`. Other code changes
 * require heavy. Only same-repository PRs can run it, either by label or
 * automatically on eligible heads when `HEAVY_AUTO` is not false.
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { renderJobSummary, shortSha, writeJobSummary } from '../lib/job-summary.mjs'

const PREVIEW_PATH_LIMIT = 10
const PLAN_BASE_PREFIX = 'plan/'

/** Head branch prefixes whose same-repository PRs run heavy automatically. */
const HEAVY_AUTO_HEAD_PREFIXES = Object.freeze(['agent/', 'task/', 'plan/'])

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

/** Skill-local scripts that keep the full source lane. */
const SKILL_SCRIPTS_DIR = /^\.agents\/skills\/[^/]+\/scripts\//u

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
  if (SKILL_SCRIPTS_DIR.test(path)) return false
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

/** A human-readable plural word for a path count. */
function pathsLabel(count) {
  return `${String(count)} ${count === 1 ? 'path' : 'paths'}`
}

function heavySkipReason(input, heavyLabel) {
  if (input.eventName !== 'pull_request') return 'event is not pull_request'
  if (input.docsOnly === true) return 'docs-only change'
  if (input.coreOnly === true && !heavyLabel) return 'core-only change without heavy label'
  if (!heavyLabel && isTrue(input.sameRepo) && input.baseRef?.startsWith(PLAN_BASE_PREFIX)) {
    return 'plan target without heavy label'
  }
  return null
}

function heavyDetail(input, heavyLabel) {
  const skip = heavySkipReason(input, heavyLabel)
  if (skip !== null) return { heavy: 'skip', reason: skip }
  if (heavyLabel) return { heavy: 'required', reason: 'heavy label present' }
  return { heavy: 'required', reason: 'code paths changed' }
}

function autoLabel(value) {
  const text = String(value ?? '').trim()
  return text === '' ? 'HEAVY_AUTO unset' : `HEAVY_AUTO=${text}`
}

function heavyRunBlockReason(input, heavy) {
  if (heavy !== 'required') return 'heavy is not required'
  if (input.sameRepo === undefined || input.sameRepo === '') return 'not a pull request run (SAME_REPO unset)'
  if (!isTrue(input.sameRepo)) return 'fork pull request'
  return null
}

function autoBranchBlockReason(input, heavyLabel) {
  if (heavyLabel) return null
  if (!autoEnabled(input.heavyAuto)) return 'HEAVY_AUTO=false'
  if (autoHeavyPrefix(input.headRef) === null) {
    const prefixes = HEAVY_AUTO_HEAD_PREFIXES.map((prefix) => `${prefix}**`).join(', ')
    return `head branch is not one of ${prefixes}`
  }
  return null
}

/** The automatic-heavy head prefix matched by a branch name, or null. */
function autoHeavyPrefix(headRef) {
  const branch = String(headRef ?? '')
  return HEAVY_AUTO_HEAD_PREFIXES.find((prefix) => branch.startsWith(prefix)) ?? null
}

function heavyRunDetail(input, heavy, heavyLabel) {
  const blocked = heavyRunBlockReason(input, heavy) ?? autoBranchBlockReason(input, heavyLabel)
  if (blocked !== null) return { heavyRun: false, reason: blocked }
  if (heavyLabel) return { heavyRun: true, reason: 'heavy label present' }
  const prefix = autoHeavyPrefix(input.headRef)
  return { heavyRun: true, reason: `same repo, ${prefix}** branch, ${autoLabel(input.heavyAuto)}` }
}

/**
 * Explain the scope-owned heavy outputs for one event.
 *
 * `eventName` is the GitHub event name. Only `pull_request` can require a heavy
 * run; a `push` (base recheck) always skips it. `heavy` is `required` or `skip`;
 * `heavy_run` is true only for a same-repository PR that still requires heavy
 * and either carries the `heavy` label or has an eligible head with automation
 * enabled. The target branch comes from `baseRef`, separate from the base SHA.
 *
 * @param {{ eventName?: string, docsOnly?: boolean, coreOnly?: boolean,
 *   baseRef?: string, headRef?: string, sameRepo?: boolean | string, heavyAuto?: boolean | string,
 *   heavyLabel?: boolean | string }} input Event, classification, and PR facts.
 * @returns {{ heavy: 'required' | 'skip', heavyRun: boolean,
 *   heavyReason: string, heavyRunReason: string }} Decision and reasons.
 */
export function explainHeavy(input) {
  const heavyLabel = isTrue(input.heavyLabel)
  const heavy = heavyDetail(input, heavyLabel)
  const heavyRun = heavyRunDetail(input, heavy.heavy, heavyLabel)
  return {
    heavy: heavy.heavy,
    heavyRun: heavyRun.heavyRun,
    heavyReason: heavy.reason,
    heavyRunReason: heavyRun.reason,
  }
}

export function decideHeavy(input) {
  const { heavy, heavyRun } = explainHeavy(input)
  return { heavy, heavyRun }
}

function gitOutput(cwd, args, label) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    const detail = String(result.stderr ?? '').trim() || `git exited with status ${String(result.status)}`
    throw new Error(`${label}: ${detail}`)
  }
  return result.stdout
}

/**
 * Read changed paths from `git diff --name-only <base> HEAD`.
 *
 * The merge commit is HEAD: its first parent is the PR base and its tree is
 * the change being merged into the current base. A two-point diff needs no
 * merge base, so it also works in the shallow scope checkout; `--head` names
 * the PR head only for logs and summaries.
 *
 * @param {{ base: string, cwd?: string }} input Comparison refs.
 * @returns {string[]} Repository-relative changed paths.
 * @throws {Error} When git exits non-zero or cannot be started.
 */
export function changedPaths({ base, cwd = process.cwd() }) {
  const output = gitOutput(
    cwd,
    ['diff', '--name-only', base, 'HEAD'],
    `git diff --name-only ${base} HEAD`,
  )
  return output.split('\n').filter((path) => path !== '')
}

function resolveCommit(ref, cwd) {
  const label = `git rev-parse --verify ${ref}^{commit}`
  return gitOutput(cwd, ['rev-parse', '--verify', `${ref}^{commit}`], label).trim()
}

function docsOnlyDetail(result) {
  const total = result.paths.length
  if (total === 0) return 'no changed paths'
  if (result.docsOnly) return `all ${pathsLabel(total)} are docs`
  const codePaths = result.paths.filter((path) => !isDocsOnlyPath(path))
  return `${String(codePaths.length)} of ${pathsLabel(total)} are code`
}

function coreOnlyDetail(result) {
  const total = result.paths.length
  if (total === 0) return 'no changed paths'
  if (result.coreOnly) return `all ${pathsLabel(total)} stay in the core tier`
  const outside = result.paths.filter((path) => !isCoreOnlyPath(path))
  return `${String(outside.length)} of ${pathsLabel(total)} leave the core tier, e.g. ${outside[0]}`
}

function pathPreviewLines(paths) {
  const preview = paths.slice(0, PREVIEW_PATH_LIMIT)
  if (paths.length <= preview.length) {
    return [`paths: ${String(paths.length)} changed`, ...preview.map((path) => `  - ${path}`)]
  }
  return [
    `paths: ${String(paths.length)} changed (first ${String(preview.length)})`,
    ...preview.map((path) => `  - ${path}`),
  ]
}

/**
 * Render the human-readable scope report printed to the job log.
 *
 * @param {{ base: string, head: string, result: { paths: string[] }, decision: object }} input Report inputs.
 * @returns {string} Multi-line report with reasons and a path preview.
 */
export function formatScopeReport({ base, head, result, decision, inputs = {} }) {
  return [
    `base=${base}`,
    `head=${head}`,
    ...scopeOptionalInputs(inputs).map(({ label, value }) => `${label}=${value}`),
    `docs_only=${String(result.docsOnly)} (${docsOnlyDetail(result)})`,
    `core_only=${String(result.coreOnly)} (${coreOnlyDetail(result)})`,
    `heavy=${decision.heavy} (${decision.heavyReason})`,
    `heavy_run=${String(decision.heavyRun)} (${decision.heavyRunReason})`,
    ...pathPreviewLines(result.paths),
  ].join('\n')
}

function scopeOptionalInputs(inputs) {
  const optional = [
    ['base_ref', inputs.baseRef, (value) => value !== undefined && value !== '', (value) => String(value)],
    ['head_ref', inputs.headRef, (value) => value !== undefined && value !== '', (value) => String(value)],
    ['same_repo', inputs.sameRepo, (value) => value !== undefined, (value) => String(value)],
    ['heavy_auto', inputs.heavyAuto, (value) => value !== undefined, (value) => value === '' ? 'unset' : String(value)],
    ['heavy_label', inputs.heavyLabel, (value) => value !== undefined, (value) => String(value)],
  ]
  return optional
    .filter(([, value, present]) => present(value))
    .map(([label, value, , format]) => ({ label, value: format(value) }))
}

function scopeChangedPathsDetail(paths) {
  if (paths.length === 0) return { summary: 'Changed paths (0)', content: 'no changed paths' }
  return { summary: `Changed paths (${String(paths.length)})`, content: paths.map((path) => `- \`${path}\``).join('\n') }
}

/**
 * Summary for the `scope` job.
 *
 * @param {{base: string, head: string, result: object, decision: object,
 *   reasons: {docsOnly: string, coreOnly: string},
 *   inputs?: Record<string, unknown>}} input Classification and decision.
 * @returns {string} Summary Markdown.
 */
export function renderScopeSummary({ base, head, result, decision, reasons, inputs = {} }) {
  return renderJobSummary({
    title: 'Scope the change',
    status: 'passed',
    conclusion: `heavy ${decision.heavy} (${decision.heavyReason}); heavy_run=${String(decision.heavyRun)} (${decision.heavyRunReason})`,
    inputs: [
      { label: 'event', value: inputs.eventName ?? 'local' },
      { label: 'base', value: shortSha(base) },
      { label: 'head', value: shortSha(head) },
      { label: 'changed paths', value: String(result.paths.length) },
      ...scopeOptionalInputs(inputs),
    ],
    results: [
      { check: 'docs_only', result: String(result.docsOnly), time: '-', reason: reasons.docsOnly },
      { check: 'core_only', result: String(result.coreOnly), time: '-', reason: reasons.coreOnly },
      { check: 'heavy', result: decision.heavy, time: '-', reason: decision.heavyReason },
      { check: 'heavy_run', result: String(decision.heavyRun), time: '-', reason: decision.heavyRunReason },
    ],
    details: [scopeChangedPathsDetail(result.paths)],
    artifacts: [],
  })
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
      'base-ref': { type: 'string' },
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
      baseRef: values['base-ref'],
      headRef: values['head-ref'],
      sameRepo: values['same-repo'],
      heavyAuto: values['heavy-auto'],
      heavyLabel: values['heavy-label'],
    },
  }
}

function flagOr(value, env, name, fallback) {
  if (value !== undefined) return value
  if (env[name] !== undefined) return env[name]
  return fallback
}

function readScope(options, environment) {
  const cwd = environment.cwd ?? process.cwd()
  const base = resolveCommit(options.base, cwd)
  const head = resolveCommit(options.head, cwd)
  return {
    base,
    head,
    result: classifyPaths(changedPaths({ base, cwd })),
  }
}

function heavyInputFor(result, options, env) {
  return {
    eventName: flagOr(options.flags.eventName, env, 'EVENT_NAME', 'pull_request'),
    docsOnly: result.docsOnly,
    coreOnly: result.coreOnly,
    baseRef: flagOr(options.flags.baseRef, env, 'BASE_REF', ''),
    headRef: flagOr(options.flags.headRef, env, 'HEAD_REF', ''),
    sameRepo: flagOr(options.flags.sameRepo, env, 'SAME_REPO', undefined),
    heavyAuto: flagOr(options.flags.heavyAuto, env, 'HEAVY_AUTO', ''),
    heavyLabel: flagOr(options.flags.heavyLabel, env, 'HEAVY_LABEL', 'false'),
  }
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

function stepSummaryFileFor(environment, env) {
  return environment.stepSummaryFile ?? env.GITHUB_STEP_SUMMARY
}


function runClassifierWithReport(args, environment = {}) {
  const options = parseOptions(args)
  const env = environment.env ?? process.env
  const scope = readScope(options, environment)
  const inputs = heavyInputFor(scope.result, options, env)
  const decision = explainHeavy(inputs)
  maybeWriteOutput(options, scope.result, decision, environment, env)
  const summaryFile = stepSummaryFileFor(environment, env)
  if (summaryFile !== undefined && summaryFile !== '') {
    writeJobSummary(renderScopeSummary({
      base: scope.base,
      head: scope.head,
      result: scope.result,
      decision,
      reasons: { docsOnly: docsOnlyDetail(scope.result), coreOnly: coreOnlyDetail(scope.result) },
      inputs,
    }), { path: summaryFile })
  }
  const report = formatScopeReport({ ...scope, decision, inputs })
  return {
    ...scope.result,
    heavy: decision.heavy,
    heavyRun: decision.heavyRun,
    report,
  }
}

/**
 * Run the classifier and optionally publish GitHub Actions step outputs.
 *
 * The heavy inputs come from flags or the workflow's environment variables
 * (`EVENT_NAME`, `BASE_REF`, `HEAD_REF`, `SAME_REPO`, `HEAVY_AUTO`, `HEAVY_LABEL`). The
 * text report goes to stdout in the CLI entry point; the full path list goes to
 * `GITHUB_STEP_SUMMARY` when Actions provides it.
 *
 * @param {string[]} args CLI arguments.
 * @param {{ cwd?: string, outputFile?: string, stepSummaryFile?: string,
 *   env?: Record<string, string | undefined> }} [environment]
 *   Injectable seams for tests.
 * @returns {{ docsOnly: boolean, coreOnly: boolean, paths: string[],
 *   heavy: 'required' | 'skip', heavyRun: boolean }} Classification and scope decision.
 */
export function runClassifier(args, environment = {}) {
  const outcome = runClassifierWithReport(args, environment)
  return {
    docsOnly: outcome.docsOnly,
    coreOnly: outcome.coreOnly,
    paths: outcome.paths,
    heavy: outcome.heavy,
    heavyRun: outcome.heavyRun,
  }
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  try {
    const outcome = runClassifierWithReport(process.argv.slice(2))
    process.stdout.write(`${outcome.report}\n`)
  } catch (error) {
    process.stderr.write(`classify-change: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
