#!/usr/bin/env node
/**
 * Refuse local `npm publish`; only the GitHub release workflow may publish.
 *
 * The `prepublishOnly` lifecycle hook runs this guard. A local shell never has
 * the OIDC identity needed for `--provenance`, and publishing from a developer
 * machine bypasses the release precheck and release gates, so anything outside
 * the GitHub Actions release workflow exits non-zero with the reason.
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Whether the current environment is the GitHub Actions release workflow.
 *
 * @param {Record<string, string | undefined>} [env] Process environment.
 * @returns {boolean} True only inside Actions running `release.yml`.
 */
export function publishAllowed(env = process.env) {
  if (env.GITHUB_ACTIONS !== 'true') return false
  const workflowRef = String(env.GITHUB_WORKFLOW_REF ?? '')
  if (workflowRef !== '') return workflowRef.includes('/.github/workflows/release.yml@')
  return String(env.GITHUB_WORKFLOW ?? '') === 'Publish plugin'
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  if (!publishAllowed(process.env)) {
    process.stderr.write(
      'publish-guard: local publishing is forbidden. Publish only by pushing a matching v* tag so '
      + 'the GitHub Actions release workflow runs its prechecks and `npm run gates -- release`; '
      + 'provenance also requires that CI identity.\n',
    )
    process.exitCode = 1
  } else {
    process.stdout.write('publish-guard: release workflow publish allowed\n')
  }
}
