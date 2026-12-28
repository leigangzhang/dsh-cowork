/**
 * Versioned E2E catalog checker.
 *
 * One fact owns one place: the tools and routes come from the suite's public
 * surface snapshot, the presets and lifecycle states from their source
 * declarations, and the scenario mapping from `tests/e2e/manifest.json`. This
 * module only checks those homes agree: the manifest version must equal the
 * package version, every scenario file must exist, every public surface key must
 * be covered by a keyless scenario or recorded in `tests/e2e/coverage-debt.json`,
 * and a debt entry that has become covered (or names a removed surface) is stale
 * and red.
 *
 * The matrix proves a key was named by a scenario; it does not prove a scenario
 * asserted everything that key can do. Boundaries still belong to unit and
 * contract tests. Release evidence lives in
 * `tests/acceptance/evidence/release.json` and is judged by
 * `tools/invariant-evidence.mjs`, not here.
 */

import { BUSINESS_TOOLS, PANEL_ROUTES } from '../tests/support/public-surface.mjs'
import { hostSupport, parseHostVersion } from '../scripts/lib/versions.mjs'

const SCENARIO_MODES = new Set(['keyless', 'live-model', 'host-bash'])
const HOST_LINE = /^\d+\.\d+$/

/**
 * Work-item states the store accepts but no shipped tool or route writes.
 *
 * `abandoned` is reachable only by reading an older or foreign document (the
 * panel counts it); there is no public abandon action, so a real-host scenario
 * cannot produce the state. The matrix checks public production, not every
 * value a parser accepts. If a producer lands, remove the entry and let the
 * normal uncovered-key rule demand a scenario.
 */
export const WORK_ITEM_STORE_ONLY_STATUSES = ['abandoned']

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * Every public key the E2E matrix must cover: tools, panel routes, presets, and
 * topic/review/work-item lifecycle states. The inbox request action/status
 * enums are wire constants whose matrix would be request shapes, not host
 * capabilities; their contract tests own them.
 *
 * @returns {Promise<string[]>} Sorted, de-duplicated keys.
 */
export async function collectSurfaceKeys() {
  const presets = await import(new URL('../src/platform/presets.ts', import.meta.url))
  const schema = await import(new URL('../src/store/schema.ts', import.meta.url))
  const keys = [
    ...BUSINESS_TOOLS.map((name) => `tool:${name}`),
    ...PANEL_ROUTES.map(([path, method]) => `route:${path} ${method}`),
    ...presets.presetDefinitions().map((definition) => `preset:${definition.id}`),
    ...schema.TOPIC_STATUSES.map((status) => `topic-status:${status}`),
    ...schema.REVIEW_STATUSES.map((status) => `review-status:${status}`),
    ...schema.WORK_ITEM_STATUSES
      .filter((status) => !WORK_ITEM_STORE_ONLY_STATUSES.includes(status))
      .map((status) => `work-item-status:${status}`),
  ]
  return [...new Set(keys)].sort()
}

/**
 * The environment ids a parsed registry declares.
 *
 * @param {object} environments Parsed `tests/acceptance/environments.json`.
 * @returns {Set<string>} Registered ids.
 */
function registeredEnvironmentIds(environments) {
  const records = Array.isArray(environments?.environments) ? environments.environments : []
  return new Set(records
    .filter((environment) => environment !== null && typeof environment === 'object')
    .map((environment) => environment.id)
    .filter(isNonEmptyString))
}

/**
 * Problems in one scenario's declared environment.
 *
 * @param {string} where Location label for messages.
 * @param {object} scenario The manifest scenario.
 * @param {Set<string>} knownEnvs Registered environment ids.
 * @returns {string[]} One message per violation.
 */
function scenarioEnvProblems(where, scenario, knownEnvs) {
  if (!isNonEmptyString(scenario.env)) return [`${where}.env must name a registered environment`]
  if (knownEnvs.has(scenario.env)) return []
  return [`${where}.env ${scenario.env} is not registered in tests/acceptance/environments.json`]
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyStringList(values) {
  return Array.isArray(values) && values.length > 0 && values.every(isNonEmptyString)
}

function isVersionText(value) {
  return parseHostVersion(value)?.text === value
}

function validExactVersions(versions) {
  return isNonEmptyStringList(versions) && new Set(versions).size === versions.length && versions.every(isVersionText)
}

function testedVersionProblems(tested) {
  if (!isNonEmptyStringList(tested)) return ['manifest.host.tested must be a non-empty string array']
  if (new Set(tested).size !== tested.length) return ['manifest.host.tested must not repeat a version']
  return []
}

function hostShapeProblems(host) {
  const problems = testedVersionProblems(host.tested)
  if (!isNonEmptyString(host.compatibleMajorMinor) || !HOST_LINE.test(host.compatibleMajorMinor)) {
    problems.push('manifest.host.compatibleMajorMinor must be "major.minor"')
  }
  if (host.compatibleVersions !== undefined && !validExactVersions(host.compatibleVersions)) {
    problems.push('manifest.host.compatibleVersions must be a non-empty list of distinct DSH versions')
  }
  return problems
}

function hostProblems(host) {
  if (!isRecord(host)) return ['manifest.host must be an object']
  const problems = hostShapeProblems(host)
  if (problems.length > 0) return problems
  const supported = host.tested.every((version) => isVersionText(version) && hostSupport(host, version).supported)
  if (!supported) {
    problems.push('manifest.host.tested must contain only supported DSH versions without surrounding whitespace')
  }
  return problems
}

function uniqueNameProblems(where, value, seen) {
  if (!isNonEmptyString(value)) return [`${where} must be a non-empty string`]
  if (seen.has(value)) return [`${where} repeats ${value}`]
  seen.add(value)
  return []
}

function debtEntryProblems(where, entry, debtKeys, known, keylessCovered) {
  if (!isRecord(entry)) return [`${where} must be an object`]
  const problems = uniqueNameProblems(`${where}.key`, entry.key, debtKeys)
  if (!isNonEmptyString(entry.reason)) problems.push(`${where}.reason must be a non-empty string`)
  if (!isNonEmptyString(entry.exitCondition)) problems.push(`${where}.exitCondition must be a non-empty string`)
  if (!known.has(entry.key)) problems.push(`${where}.key names no live public surface: ${String(entry.key)}`)
  else if (keylessCovered.has(entry.key)) problems.push(`${where}.key is already covered by a keyless scenario; delete the stale entry`)
  return problems
}

function coverageProblems(debt, surfaceKeys, known, keylessCovered) {
  const problems = []
  const debtKeys = new Set()
  if (!Array.isArray(debt?.entries)) {
    problems.push('tests/e2e/coverage-debt.json must declare an entries array')
  } else {
    for (const [index, entry] of debt.entries.entries()) {
      problems.push(...debtEntryProblems(`coverage-debt.entries[${index}]`, entry, debtKeys, known, keylessCovered))
    }
  }
  for (const key of surfaceKeys) {
    if (!keylessCovered.has(key) && !debtKeys.has(key)) {
      problems.push(`public key has no keyless scenario and no reviewed debt entry: ${key}`)
    }
  }
  return problems
}

function scenarioProblems(where, scenario, ids, knownEnvs) {
  const problems = uniqueNameProblems(`${where}.id`, scenario.id, ids)
  if (!SCENARIO_MODES.has(scenario.mode)) problems.push(`${where}.mode must be keyless or live-model`)
  problems.push(...scenarioEnvProblems(where, scenario, knownEnvs))
  if (!isNonEmptyString(scenario.summary)) problems.push(`${where}.summary must be a non-empty string`)
  return problems
}

function scenarioCoverageProblems(where, scenario, known, keylessCovered) {
  const problems = []
  for (const key of scenario.covers) {
    if (!known.has(key)) problems.push(`${where}.covers names unknown public key: ${String(key)}`)
    else if (scenario.mode === 'keyless') keylessCovered.add(key)
  }
  return problems
}

function manifestHeaderProblems(manifest, packageVersion) {
  const problems = []
  if (manifest.formatVersion !== 1) problems.push(`manifest.formatVersion must be 1, got ${JSON.stringify(manifest.formatVersion)}`)
  if (!isNonEmptyString(manifest.pluginVersion)) problems.push('manifest.pluginVersion must be a non-empty string')
  else if (manifest.pluginVersion !== packageVersion) {
    problems.push(`manifest.pluginVersion ${manifest.pluginVersion} does not match package.json ${packageVersion}`)
  }
  problems.push(...hostProblems(manifest.host))
  return problems
}

/**
 * Check one manifest + debt pair against the live public surface.
 *
 * @param {object} input
 * @param {string} input.packageVersion Version from `package.json`.
 * @param {object} input.manifest Parsed `tests/e2e/manifest.json`.
 * @param {object} input.debt Parsed `tests/e2e/coverage-debt.json`.
 * @param {string[]} input.surfaceKeys Output of {@link collectSurfaceKeys}.
 * @param {object} input.environments Parsed `tests/acceptance/environments.json`.
 * @returns {string[]} One message per violation.
 */
export function e2eManifestProblems({
  packageVersion,
  manifest,
  debt,
  surfaceKeys,
  environments,
}) {
  if (!isRecord(manifest)) return ['tests/e2e/manifest.json must be a JSON object']
  const problems = manifestHeaderProblems(manifest, packageVersion)
  const known = new Set(surfaceKeys)
  const knownEnvs = registeredEnvironmentIds(environments)
  const scenarios = Array.isArray(manifest.scenarios) ? manifest.scenarios : []
  if (scenarios.length === 0) problems.push('manifest.scenarios must be a non-empty array')
  const ids = new Set()
  const keylessCovered = new Set()
  let hasKeyless = false
  for (const [index, scenario] of scenarios.entries()) {
    const where = `manifest.scenarios[${index}]`
    if (!isRecord(scenario)) {
      problems.push(`${where} must be an object`)
      continue
    }
    problems.push(...scenarioProblems(where, scenario, ids, knownEnvs))
    if (!Array.isArray(scenario.covers) || scenario.covers.length === 0) {
      problems.push(`${where}.covers must be a non-empty array`)
      continue
    }
    problems.push(...scenarioCoverageProblems(where, scenario, known, keylessCovered))
    if (scenario.mode === 'keyless') hasKeyless = true
  }
  if (!hasKeyless) problems.push('manifest must declare at least one keyless scenario')

  problems.push(...coverageProblems(debt, surfaceKeys, known, keylessCovered))
  return problems
}
