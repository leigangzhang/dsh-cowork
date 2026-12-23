#!/usr/bin/env node
/**
 * Validate the release head before any release gate runs.
 *
 * Release publishes only a commit already vetted on main: the tag commit must
 * be an ancestor of `origin/main`, must come from a merged pull request whose
 * PR head passed the required check `Require all checks to pass`, the push CI
 * on main for the commit must not have failed, and the newest Heavy Nightly
 * run for that commit must have succeeded. A commit not produced by a merged
 * PR (for example a direct push) fails closed. Each failure names how to
 * supply the missing evidence instead of silently republishing.
 *
 * Usage: GH_TOKEN=<token> GITHUB_REPOSITORY=owner/repo RELEASE_SHA=<sha> \
 *   node scripts/ci/release-precheck.mjs
 */
import { spawnSync } from 'node:child_process'
import { runScript } from '../cli-entry.mjs'
import { requiredEnv, requireHeavyNightly } from './require-heavy-nightly.mjs'

const REQUIRED_CHECK = 'Require all checks to pass'
const DEFAULT_MAIN_REF = 'origin/main'
const CI_WORKFLOW = 'ci.yml'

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

function ghApi({ path, token, env }) {
  const result = spawnSync('gh', ['api', path], { encoding: 'utf8', env: { ...env, GH_TOKEN: token } })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`gh api ${path} failed: ${ghFailure(result)}`)
  return parseGhJson(path, result.stdout)
}

/**
 * Query the required check run on one commit.
 *
 * @param {{repository: string, sha: string, token: string,
 *   env?: Record<string, string | undefined>}} input Request context.
 * @returns {{state: string, ok: boolean, path: string}} Observed state.
 */
export function requireRequiredCheck({ repository, sha, token, env = process.env }) {
  // GitHub returns the newest check runs first. A truncated page can only omit
  // older runs: a missing success on this page is reported as `missing` and
  // fails closed, and a newer non-success is never overridden by an older page.
  const path = `repos/${repository}/commits/${sha}/check-runs?check_name=${encodeURIComponent(REQUIRED_CHECK)}&per_page=20`
  const response = ghApi({ path, token, env })
  const state = requiredCheckState(response, sha)
  return { state, ok: state === 'success', path }
}

/**
 * Find the merged pull request whose merge commit is `releaseSha`.
 *
 * A merge commit created by merging a PR has `merged_at` set and
 * `merge_commit_sha === releaseSha`; a direct push matches no PR and fails
 * closed instead of treating a skipped required check as success.
 *
 * @param {{repository: string, releaseSha: string, token: string,
 *   env?: Record<string, string | undefined>}} input Request context.
 * @returns {{ok: boolean, state: string, headSha: string|null, path: string}} PR verdict.
 */
export function findMergedPullRequest({ repository, releaseSha, token, env = process.env }) {
  const path = `repos/${repository}/commits/${releaseSha}/pulls?per_page=100`
  const response = ghApi({ path, token, env })
  const pulls = Array.isArray(response) ? response : []
  const merged = pulls.filter((pull) => Boolean(pull)
    && typeof pull === 'object'
    && pull.merged_at !== null
    && pull.merged_at !== undefined
    && pull.merge_commit_sha === releaseSha
    && typeof pull.head?.sha === 'string'
    && pull.head.sha !== '')
  const chosen = merged.sort((left, right) => String(right.merged_at).localeCompare(String(left.merged_at)))[0]
  if (chosen === undefined) return { ok: false, state: 'missing', headSha: null, path }
  return { ok: true, state: 'merged', headSha: chosen.head.sha, path }
}

/**
 * Pick the newest push CI workflow run for one commit.
 *
 * @param {object|undefined} response GitHub workflow-runs response.
 * @param {string} sha Release head commit.
 * @returns {string} `success`, `missing`, a non-completed status, or a conclusion.
 */
export function mainPushCiState(response, sha) {
  const runs = Array.isArray(response?.workflow_runs) ? response.workflow_runs : []
  const pushRuns = runs
    .filter((run) => Boolean(run) && run.head_sha === sha && run.event === 'push')
    .sort((left, right) => String(right.created_at ?? '').localeCompare(String(left.created_at ?? '')))
  const latest = pushRuns[0]
  if (latest === undefined) return 'missing'
  if (latest.status !== 'completed') return latest.status ?? 'incomplete'
  return latest.conclusion ?? 'unknown'
}

/**
 * Verify the push CI workflow run on main for the merge commit has no failure.
 *
 * @param {{repository: string, releaseSha: string, token: string,
 *   env?: Record<string, string | undefined>}} input Request context.
 * @returns {{state: string, ok: boolean, path: string}} Observed state.
 */
export function requireMainPushCi({ repository, releaseSha, token, env = process.env }) {
  // Runs are newest first as well; a truncated older page cannot supply a
  // passing state that is absent from this page, so a missing page fails closed.
  const path = `repos/${repository}/actions/workflows/${CI_WORKFLOW}/runs?head_sha=${releaseSha}&per_page=20`
  const response = ghApi({ path, token, env })
  const state = mainPushCiState(response, releaseSha)
  return { state, ok: state === 'success', path }
}

/**
 * Run all release prechecks and collect every failure with a hint.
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
  const pull = findMergedPullRequest({ repository, releaseSha, token, env })
  let checkState = 'missing'
  let pushCiState = 'missing'
  if (!pull.ok) {
    problems.push(
      `release head ${releaseSha} was not produced by a merged pull request (no merged PR has merge_commit_sha ${releaseSha}); `
      + 'release only publishes PR merge commits vetted by the required check. Merge a reviewed PR and rerun the release workflow.',
    )
  } else {
    const check = requireRequiredCheck({ repository, sha: pull.headSha, token, env })
    checkState = check.state
    if (!check.ok) {
      problems.push(
        `release head ${releaseSha} merged PR head ${pull.headSha} required check "${REQUIRED_CHECK}" is ${check.state}; `
        + 'rerun CI on that PR head until the required check succeeds, then rerun the release workflow.',
      )
    }
    const pushCi = requireMainPushCi({ repository, releaseSha, token, env })
    pushCiState = pushCi.state
    if (!pushCi.ok) {
      problems.push(
        `release head ${releaseSha} main push CI (${CI_WORKFLOW}) is ${pushCi.state}; `
        + 'wait for the push CI run on main to succeed or rerun it, then rerun the release workflow.',
      )
    }
  }
  const heavy = requireHeavyNightly({ repository, releaseSha, token, env })
  if (!heavy.ok) {
    problems.push(
      `release head ${releaseSha} has no successful Heavy Nightly run (latest: ${heavy.state}); `
      + 'dispatch heavy-nightly.yml with --ref <tag or branch at this commit> (only a branch or tag name is accepted, '
      + 'not a raw SHA), wait for success, then rerun the release workflow.',
    )
  }
  return {
    ok: problems.length === 0,
    problems,
    states: {
      onMain: onMain.ok,
      pull: pull.state,
      check: checkState,
      pushCi: pushCiState,
      heavy: heavy.state,
    },
  }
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
  process.stdout.write(`Release precheck for ${env.RELEASE_SHA}: on main, merged PR required check success, main push CI success, Heavy Nightly success\n`)
}, 'release-precheck')
