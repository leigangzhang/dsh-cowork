#!/usr/bin/env node
/**
 * Validate the release head before any release gate runs.
 *
 * Release publishes only a commit already vetted on main: the tag commit must
 * be an ancestor of `origin/main`, the required PR check
 * `Require all checks to pass` must be a success on that commit, and the newest
 * Heavy Nightly run for that commit must have succeeded. Each failure names how
 * to supply the missing evidence instead of silently republishing.
 *
 * Usage: GH_TOKEN=<token> GITHUB_REPOSITORY=owner/repo RELEASE_SHA=<sha> \
 *   node scripts/ci/release-precheck.mjs
 */
import { spawnSync } from 'node:child_process'
import { runScript } from '../cli-entry.mjs'
import { requiredEnv, requireHeavyNightly } from './require-heavy-nightly.mjs'

const REQUIRED_CHECK = 'Require all checks to pass'
const DEFAULT_MAIN_REF = 'origin/main'

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Run git and return the raw result. */
function gitResult(args, cwd) {
  return spawnSync('git', args, { cwd, encoding: 'utf8' })
}

/**
 * Whether `sha` is an ancestor of the live main branch.
 *
 * @param {{sha: string, cwd?: string, mainRef?: string}} input Commit and ref.
 * @returns {{ok: boolean, mainRef: string}} Verdict and ref checked.
 * @throws {Error} When git cannot verify the ancestry (for example a shallow checkout).
 */
export function tagOnMain({ sha, cwd = process.cwd(), mainRef = DEFAULT_MAIN_REF }) {
  const result = gitResult(['merge-base', '--is-ancestor', sha, mainRef], cwd)
  if (result.error !== undefined) throw new Error(`cannot run git: ${result.error.message}`)
  if (result.status === 0) return { ok: true, mainRef }
  if (result.status === 1) return { ok: false, mainRef }
  const detail = String(result.stderr ?? '').trim() || `git exited with status ${String(result.status)}`
  throw new Error(`cannot verify ${sha} is on ${mainRef}: ${detail}`)
}

/**
 * Pick the newest `Require all checks to pass` check run for `sha`.
 *
 * @param {object|undefined} response GitHub check-runs response.
 * @param {string} sha Release head commit.
 * @returns {string} `success`, `missing`, a non-completed status, or a conclusion.
 */
export function requiredCheckState(response, sha) {
  const runs = Array.isArray(response?.check_runs) ? response.check_runs : []
  const matching = runs
    .filter((run) => Boolean(run) && run.head_sha === sha && run.name === REQUIRED_CHECK)
    .sort((left, right) => String(right.started_at ?? '').localeCompare(String(left.started_at ?? '')))
  const latest = matching[0]
  if (latest === undefined) return 'missing'
  if (latest.status !== 'completed') return latest.status ?? 'incomplete'
  return latest.conclusion ?? 'unknown'
}

function ghFailure(result) {
  const detail = String(result.stderr ?? '').trim()
  if (detail !== '') return detail
  return `gh exited with status ${String(result.status)}`
}

function parseGhJson(path, stdout) {
  try {
    return JSON.parse(stdout)
  } catch (error) {
    throw new Error(`gh api ${path} returned invalid JSON: ${errorMessage(error)}`)
  }
}

/**
 * Query the required check run for the release commit.
 *
 * @param {{repository: string, releaseSha: string, token: string,
 *   env?: Record<string, string | undefined>}} input Request context.
 * @returns {{state: string, ok: boolean, path: string}} Observed state.
 */
export function requireRequiredCheck({ repository, releaseSha, token, env = process.env }) {
  const path = `repos/${repository}/commits/${releaseSha}/check-runs?check_name=${encodeURIComponent(REQUIRED_CHECK)}&per_page=20`
  const result = spawnSync('gh', ['api', path], { encoding: 'utf8', env: { ...env, GH_TOKEN: token } })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`gh api ${path} failed: ${ghFailure(result)}`)
  const state = requiredCheckState(parseGhJson(path, result.stdout), releaseSha)
  return { state, ok: state === 'success', path }
}

/**
 * Run all three release prechecks and collect every failure with a hint.
 *
 * @param {{repository: string, releaseSha: string, token: string, cwd?: string,
 *   mainRef?: string, env?: Record<string, string | undefined>}} input Request context.
 * @returns {{ok: boolean, problems: string[], states: object}} Verdict and observations.
 */
export function releasePrecheck({
  repository,
  releaseSha,
  token,
  cwd = process.cwd(),
  mainRef = DEFAULT_MAIN_REF,
  env = process.env,
}) {
  const problems = []
  const onMain = tagOnMain({ sha: releaseSha, cwd, mainRef })
  if (!onMain.ok) {
    problems.push(
      `release head ${releaseSha} is not on ${mainRef}; release only publishes commits merged to main. `
      + 'Merge the commit to main and rerun the release workflow.',
    )
  }
  const check = requireRequiredCheck({ repository, releaseSha, token, env })
  if (!check.ok) {
    problems.push(
      `release head ${releaseSha} required check "${REQUIRED_CHECK}" is ${check.state}; `
      + 'rerun CI on that commit until the required check succeeds (push a fix or re-add the recheck label), '
      + 'then rerun the release workflow.',
    )
  }
  const heavy = requireHeavyNightly({ repository, releaseSha, token, env })
  if (!heavy.ok) {
    problems.push(
      `release head ${releaseSha} has no successful Heavy Nightly run (latest: ${heavy.state}); `
      + 'dispatch heavy-nightly.yml with --ref <tag or branch at this commit> (only a branch or tag name is accepted, '
      + 'not a raw SHA), wait for success, then rerun the release workflow.',
    )
  }
  return { ok: problems.length === 0, problems, states: { onMain: onMain.ok, check: check.state, heavy: heavy.state } }
}

runScript(import.meta.url, () => {
  const env = process.env
  const outcome = releasePrecheck({
    repository: requiredEnv(env, 'GITHUB_REPOSITORY'),
    releaseSha: requiredEnv(env, 'RELEASE_SHA'),
    token: requiredEnv(env, 'GH_TOKEN'),
    env,
  })
  if (!outcome.ok) {
    for (const problem of outcome.problems) process.stderr.write(`::error::${problem}\n`)
    process.exitCode = 1
    return
  }
  process.stdout.write(`Release precheck for ${env.RELEASE_SHA}: on main, required check success, Heavy Nightly success\n`)
}, 'release-precheck')
