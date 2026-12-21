#!/usr/bin/env node
/**
 * Require a successful Heavy Nightly run on the release head.
 *
 * A release publishes only when the newest `Heavy Nightly` workflow run whose
 * `head_sha` is the tag commit completed with `success`. The API can return an
 * earlier failure beside a newer success, so the script selects the newest run
 * by `created_at` instead of trusting array order. A missing run, an unfinished
 * run, or a non-success conclusion fails with the observed state.
 *
 * Usage: GH_TOKEN=<token> GITHUB_REPOSITORY=owner/repo RELEASE_SHA=<sha> \
 *   node scripts/ci/require-heavy-nightly.mjs
 */
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const NIGHTLY_WORKFLOW = 'heavy-nightly.yml'

/**
 * Pick the newest Heavy Nightly run for one commit and return its state.
 *
 * @param {Array<object>|undefined} runs Workflow runs from the API.
 * @param {string} releaseSha Release head commit SHA.
 * @returns {string} `success`, `missing`, a non-completed status, or a conclusion.
 */
export function latestNightlyState(runs, releaseSha) {
  const matching = (Array.isArray(runs) ? runs : [])
    .filter((run) => run?.head_sha === releaseSha)
    .sort((left, right) => String(right.created_at).localeCompare(String(left.created_at)))
  const latest = matching[0]
  if (latest === undefined) return 'missing'
  if (latest.status !== 'completed') return latest.status ?? 'incomplete'
  return latest.conclusion ?? 'unknown'
}

/**
 * Query the workflow runs and compare the latest one with `success`.
 *
 * @param {{repository: string, releaseSha: string, token: string,
 *   env?: Record<string, string | undefined>}} input Request context.
 * @returns {{state: string, ok: boolean, path: string}} Observed state.
 */
export function requireHeavyNightly({ repository, releaseSha, token, env = process.env }) {
  const path = `repos/${repository}/actions/workflows/${NIGHTLY_WORKFLOW}/runs?head_sha=${releaseSha}&per_page=20`
  const result = spawnSync('gh', ['api', path], {
    encoding: 'utf8',
    env: { ...env, GH_TOKEN: token },
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    const detail = String(result.stderr ?? '').trim() || `gh exited with status ${String(result.status)}`
    throw new Error(`gh api ${path} failed: ${detail}`)
  }
  let parsed
  try {
    parsed = JSON.parse(result.stdout)
  } catch (error) {
    throw new Error(`gh api ${path} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  const state = latestNightlyState(parsed?.workflow_runs, releaseSha)
  return { state, ok: state === 'success', path }
}

function requiredEnv(env, name) {
  const value = env[name]
  if (value === undefined || value === '') throw new Error(`${name} is not set`)
  return value
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  try {
    const env = process.env
    const repository = requiredEnv(env, 'GITHUB_REPOSITORY')
    const releaseSha = requiredEnv(env, 'RELEASE_SHA')
    const token = requiredEnv(env, 'GH_TOKEN')
    const outcome = requireHeavyNightly({ repository, releaseSha, token, env })
    if (!outcome.ok) {
      process.stderr.write(
        `::error::release head ${releaseSha} has no successful Heavy Nightly run (latest: ${outcome.state}); run Heavy Nightly on this commit before tagging\n`,
      )
      process.exitCode = 1
    } else {
      process.stdout.write(`Heavy Nightly on ${releaseSha}: success\n`)
    }
  } catch (error) {
    process.stderr.write(`require-heavy-nightly: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
