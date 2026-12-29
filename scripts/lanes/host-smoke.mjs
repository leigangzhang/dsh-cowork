#!/usr/bin/env node
/**
 * Built-artifact host smoke.
 *
 * This is the real entry path that `npm test` cannot cover: pack the current
 * lib into a tarball, install it into a throwaway DSH profile, boot `dsh web`,
 * exchange the printed token for a cookie, and read the plugin's loopback
 * health route.
 *
 * The smoke is keyless. It proves the package loads, the bundle patch inserts
 * the plugin, and the panel API rejects an unauthenticated request. The full
 * M12 chain still needs a model and remains a separate observational lane.
 *
 * The graph runs this channel once per host role (`DSH_HOST_ROLE`, default
 * `latest`). Before a host boots, `hostMatrixPreflight` validates both
 * binaries: a missing floor binary is a named skip outside strict mode and a
 * failure under `DSH_HOST_SMOKE_STRICT=1`, and a floor binary below
 * `package.json` `engines.dsh` always fails with the expected range. A passing
 * run writes `.dsh-cowork/lanes/<runId>/test-host-smoke[-floor].json` carrying the
 * role, version, and binary-path hash so `release.json` can list both hosts.
 */
import { realpathSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runScript } from '../cli-entry.mjs'
import { consumerBuild } from '../build/build-artifact.mjs'
import { commandRecord, hashInputs, publishLaneResult } from '../lib/lane-result.mjs'
import {
  authCookieFrom,
  hostChecks,
  hostIdentityFor,
  hostMatrixPreflight,
  hostRoleFrom,
  profilePatch,
  installSignalCleanup,
  readyUrlFrom,
  startDshHost,
} from '../lib/dsh-host-session.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')

// Kept as named exports because the host-free guard imports these directly.
export { authCookieFrom, hostChecks, profilePatch, readyUrlFrom }

/**
 * Resolve the lane's host before any temporary profile exists.
 *
 * The floor lane is the one that proves the pair, so it runs the matrix
 * preflight; the latest lane (the PR heavy path) only proves its own binary.
 * Both throw the preflight error the caller turns into a strict failure or a
 * named skip.
 */
function resolveLaneMatrix(role, packageJson) {
  if (role !== 'floor') {
    hostIdentityFor({ role, packageJson })
    return null
  }
  return hostMatrixPreflight({ packageJson })
}

/** The lane id one role writes: the floor role is its own evidence channel. */
function laneIdFor(role) {
  return role === 'floor' ? 'test-host-smoke-floor' : 'test-host-smoke'
}

/** Record one passing smoke for the host matrix. */
function recordSmoke({ role, host, checks, startedAt, finishedAt }) {
  return publishLaneResult({
    cwd: root,
    gateId: laneIdFor(role),
    command: commandRecord({ cwd: root, startedAt, finishedAt }),
    results: { tarballSha256: host.tarballSha256, installed: true, checks: checks.map(({ name, passed, detail }) => ({ name, passed, detail })) },
    inputsSha256: hashInputs(root, ['package.json']),
    host: host.host,
  }, host.build)
}

async function main() {
  const role = hostRoleFrom(process.env)
  const strict = process.env.DSH_HOST_SMOKE_STRICT === '1'
  const packageJson = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  let matrix
  try {
    matrix = resolveLaneMatrix(role, packageJson)
  } catch (error) {
    if (strict) throw error
    console.log(`SKIP test-host-smoke: ${error instanceof Error ? error.message : String(error)} (set DSH_HOST_SMOKE_STRICT=1 to make this fatal)`)
    return
  }

  const repoPath = realpathSync(root)
  const startedAt = new Date().toISOString()
  let host
  const uninstall = installSignalCleanup(async () => { if (host !== undefined) await host.stop() })
  try {
    const build = await consumerBuild(root, 'release')
    host = await startDshHost({
      build,
      role,
      patchRepoPath: repoPath,
      cwd: root,
      profileName: 'cowork-smoke',
      prefix: 'cowork-host-smoke-',
      patchOptions: { superAgent: true },
    })
    const [unauthApi, unauthPlanApi, healthResponse] = await Promise.all([
      fetch(`${host.origin}/api/cowork.overview?sessionId=host-smoke-missing`, { redirect: 'manual' }),
      fetch(`${host.origin}/api/cowork/snapshot?sessionId=host-smoke-missing`, { redirect: 'manual' }),
      fetch(`${host.origin}/dsh-cowork/probe/health`, {
        headers: { cookie: host.cookie },
        redirect: 'manual',
      }),
    ])
    const health = await healthResponse.json()
    const checks = hostChecks({
      healthStatus: healthResponse.status,
      health,
      unauthApiStatus: unauthApi.status,
      unauthPlanApiStatus: unauthPlanApi.status,
      expectedPlugin: host.packageJson.name,
      expectedVersion: host.packageJson.version,
      expectedRepoPath: repoPath,
    })
    const failures = checks.filter((check) => !check.passed)
    if (failures.length > 0) {
      throw new Error(`test-host-smoke checks failed: ${failures.map((entry) => `${entry.name}=${entry.detail}`).join(', ')}`)
    }
    await recordSmoke({ role, host, checks, startedAt, finishedAt: new Date().toISOString() })
    const matrixNote = matrix === null ? '' : ` (matrix floor ${matrix.floor.version}, latest ${matrix.latest.version})`
    console.log(`PASS test-host-smoke (${role}): ${checks.length}/${checks.length} checks, plugin ${host.packageJson.name}@${host.packageJson.version}, DSH ${host.host.version}${matrixNote}`)
  } finally {
    uninstall()
    if (host !== undefined) await host.stop()
  }
}

runScript(import.meta.url, main, 'host-smoke')
