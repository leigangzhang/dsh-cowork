#!/usr/bin/env node
/**
 * Mechanical coverage contract and changed-file gap report.
 *
 * Two readers share this module:
 * - `npm run check:repo-rules` uses {@link coverageContractProblems} to reject a browser
 *   TSX surface without a reviewed floor before any heavy run starts.
 * - `npm run coverage:gaps -- --base <ref>` uses {@link collectCoverageGaps} to
 *   bind the current worktree identity to the layered coverage reports, reuse
 *   matching reports without rerunning the lanes, and print changed-file
 *   uncovered lines plus changed public surfaces missing from the E2E manifest.
 *
 * The gap report writes only the gitignored `coverage/` reports and the
 * workflow-provided `HEAVY_GAP_REPORT` observation file. It never edits a
 * floor, manifest, or committed evidence file.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { collectChangeScope } from '../scripts/review/change-scope.mjs'
import { collectGateArtifact } from '../scripts/review/gate-artifact.mjs'
import { CLIENT_BROWSER_BLOCKED } from '../scripts/lib/client-coverage.mjs'
import { claimCoverage, coverageSources, readCoverage, UNIT, BROWSER, LAYER, claimRun, independentEnvironment, publishStandalone } from './gates/coverage-bundle.mjs'
import { randomUUID } from 'node:crypto'
import { runCoverageChild, withCoverageControl } from './gates/process.mjs'
import { parseLcov, uncoveredLines } from '../scripts/lib/coverage-lcov.mjs'
import { isTypeOnly, sourceFilesIn, validateOwnershipMap } from '../scripts/lib/coverage-owners.mjs'
import { runScript } from '../scripts/lib/cli-support.mjs'

const here = dirname(fileURLToPath(import.meta.url))

/** Repository root used by the CLI and the check integration. */
export const REPO_ROOT = resolve(here, '..')

/** Paths read by the gap report. */
export const COVERAGE_GAP_PATHS = Object.freeze({
  map: 'tools/coverage-map.json',
  floors: 'tools/coverage-browser-floors.json',
  unitMeta: 'coverage/unit.json',
  browserClient: 'coverage/client.json',
  layered: 'coverage/layered.json',
  unitLcov: 'coverage/unit.lcov',
  browserLcov: 'coverage/browser.lcov',
  manifest: 'tests/e2e/manifest.json',
})

const FLOOR_KEYS = new Set(['lineCoverage', 'functionCoverage'])
const SOURCE_EXTENSION = /\.(?:ts|tsx)$/
const PANEL_CONTRACT_FILES = new Set(['src/panel/api-contract.ts', 'src/panel/inbox-contract.ts'])
const PRESET_FILE = 'src/platform/presets.ts'
const SCHEMA_FILE = 'src/store/schema.ts'

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function sameJson(left, right) {
  return isDeepStrictEqual(left, right)
}

function readOptionalJson(path) {
  try {
    return readJson(path)
  } catch {
    return null
  }
}

function normalizePaths(paths) {
  return [...new Set(paths.map((path) => String(path).trim()).filter((path) => path !== ''))].sort()
}

function floorEntryFailures(file, floor, byPath, path) {
  if (byPath.get(file)?.lane !== 'browser') {
    return [`${path}: floor names no browser source file: ${file}`]
  }
  if (floor === null || typeof floor !== 'object' || Array.isArray(floor)) {
    return [`${path}: floor for ${file} must be an object`]
  }
  return Object.entries(floor).flatMap(([key, value]) => {
    if (!FLOOR_KEYS.has(key)) return [`${path}: floor for ${file} has unknown key ${key}`]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
      return [`${path}: floor ${file}.${key} must be a number in 0..100`]
    }
    return []
  })
}

function missingFloorFailures(files, byPath, blocked, path) {
  const failures = []
  for (const [file, entry] of byPath) {
    if (entry.lane !== 'browser' || blocked[file] !== undefined) continue
    if (files[file] === undefined) failures.push(`${path}: reviewed browser floors are missing ${file}`)
  }
  return failures
}

/**
 * Validate one parsed `tools/coverage-browser-floors.json` against the owner map.
 *
 * The browser checker still applies the actual percentages to a live report;
 * this function owns the static half: every non-blocked browser-owned file has
 * a floor, every named file is browser-owned, and only reviewed numeric keys
 * are accepted.
 *
 * @param {unknown} parsed Parsed floor file, or null when it does not exist.
 * @param {Map<string, {lane: string}>} byPath Validated coverage owner map.
 * @param {{path?: string, blocked?: Record<string, object>}} [options] Labels and blocked surface set.
 * @returns {{files: Record<string, object>|null, failures: string[]}} Parsed floor map and violations.
 */
export function browserFloorFileProblems(parsed, byPath, options = {}) {
  const path = options.path ?? COVERAGE_GAP_PATHS.floors
  const blocked = options.blocked ?? CLIENT_BROWSER_BLOCKED
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
    || parsed.version !== 1 || parsed.files === null || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) {
    return { files: null, failures: [`${path} must be an object with version 1 and a files map`] }
  }
  const files = parsed.files
  const failures = Object.entries(files)
    .flatMap(([file, floor]) => floorEntryFailures(file, floor, byPath, path))
  failures.push(...missingFloorFailures(files, byPath, blocked, path))
  return { files, failures }
}

/**
 * Run the static half of the coverage contract used by `npm run check:repo-rules`.
 *
 * A changed TSX surface cannot exist without a browser owner and a reviewed
 * floor: the owner map is validated against the whole source tree, then the
 * floor file is validated against that map. A type-only source file needs no
 * runtime floor and is left to the owner map's type-only rule.
 *
 * @param {string} [cwd] Repository root.
 * @returns {string[]} One message per contract violation.
 */
export function coverageContractProblems(cwd = REPO_ROOT) {
  const failures = []
  let parsedMap = null
  try {
    parsedMap = readJson(resolve(cwd, COVERAGE_GAP_PATHS.map))
  } catch (error) {
    failures.push(`${COVERAGE_GAP_PATHS.map} is unreadable: ${error instanceof Error ? error.message : String(error)}`)
  }
  const discovered = sourceFilesIn(cwd)
  const ownership = parsedMap === null
    ? { failures: [], byPath: new Map() }
    : validateOwnershipMap(parsedMap, discovered, { cwd })
  failures.push(...ownership.failures)

  let parsedFloors = null
  try {
    parsedFloors = readJson(resolve(cwd, COVERAGE_GAP_PATHS.floors))
  } catch (error) {
    if (error?.code === 'ENOENT') failures.push(`${COVERAGE_GAP_PATHS.floors} is missing`)
    else failures.push(`${COVERAGE_GAP_PATHS.floors} is unreadable: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (parsedFloors !== null) {
    failures.push(...browserFloorFileProblems(parsedFloors, ownership.byPath, { path: COVERAGE_GAP_PATHS.floors }).failures)
  }
  return failures
}

/**
 * Build the current public-surface owner map used to turn changed source paths
 * into changed surface keys. The live key list comes from the suite snapshot;
 * this mapping only decides which changed source file owns which key.
 *
 * @returns {Promise<{keys: string[], byFile: Map<string, string[]>}>} Surface keys and file owners.
 */
function addSurfaceOwner(byFile, file, key) {
  const owned = byFile.get(file) ?? []
  owned.push(key)
  byFile.set(file, owned)
}

function addToolOwners(byFile, domains) {
  for (const [file, tools] of domains) {
    for (const tool of tools) addSurfaceOwner(byFile, file, `tool:${tool}`)
  }
}

function addPanelOwners(byFile, routes) {
  for (const file of PANEL_CONTRACT_FILES) {
    for (const [route, method] of routes) addSurfaceOwner(byFile, file, `route:${route} ${method}`)
  }
}

function addStateOwners(byFile, keys) {
  for (const key of keys) {
    if (key.startsWith('preset:')) addSurfaceOwner(byFile, PRESET_FILE, key)
    else if (key.startsWith('topic-status:') || key.startsWith('review-status:') || key.startsWith('work-item-status:')) {
      addSurfaceOwner(byFile, SCHEMA_FILE, key)
    }
  }
}

async function surfaceOwners() {
  const publicSurface = await import(new URL('../tests/support/public-surface.mjs', import.meta.url))
  const { collectSurfaceKeys } = await import(new URL('./e2e-coverage.mjs', import.meta.url))
  const keys = await collectSurfaceKeys()
  const byFile = new Map()
  addToolOwners(byFile, publicSurface.TOOL_DOMAINS)
  addPanelOwners(byFile, publicSurface.PANEL_ROUTES)
  addStateOwners(byFile, keys)
  for (const owned of byFile.values()) owned.sort()
  return { keys, byFile }
}

/**
 * Return changed public surface keys whose owner source file changed.
 *
 * @param {string[]} changedPaths Repository-relative paths.
 * @returns {Promise<string[]>} Sorted, de-duplicated surface keys.
 */
export async function changedSurfaceKeys(changedPaths) {
  const { byFile } = await surfaceOwners()
  const keys = new Set()
  for (const path of normalizePaths(changedPaths)) {
    for (const key of byFile.get(path) ?? []) keys.add(key)
  }
  return [...keys].sort()
}

/**
 * Return changed surface keys absent from every E2E scenario's `covers` list.
 *
 * A debt entry is a reviewed exception for the static manifest gate; this
 * report intentionally still names the missing scenario so a human can see the
 * gap rather than only the exception.
 *
 * @param {{scenarios?: Array<{covers?: string[]}>}} manifest Parsed E2E manifest.
 * @param {string[]} keys Changed surface keys.
 * @returns {string[]} Missing keys, sorted.
 */
export function missingManifestCovers(manifest, keys) {
  const covered = new Set()
  for (const scenario of manifest?.scenarios ?? []) {
    for (const key of scenario?.covers ?? []) covered.add(key)
  }
  return [...new Set(keys)].filter((key) => !covered.has(key)).sort()
}

/**
 * Report uncovered lines for changed TypeScript/TSX files.
 *
 * A file that changed but has no coverage record is a gap unless it is
 * type-only, which cannot produce executable lines. Unit and browser records
 * are unioned defensively even though the owner map makes them exclusive.
 *
 * @param {{changedPaths: string[], unitRecords: Map<string, object>,
 *   browserRecords: Map<string, object>, cwd?: string}} input Reports and paths.
 * @returns {Array<{file: string, hasRecord: boolean, lines: number[]}>} Per-file gaps.
 */
export function changedFileGaps({ changedPaths, unitRecords, browserRecords, cwd = REPO_ROOT }) {
  const gaps = []
  for (const file of normalizePaths(changedPaths)) {
    if (!file.startsWith('src/') || !SOURCE_EXTENSION.test(file)) continue
    const records = [unitRecords.get(file), browserRecords.get(file)].filter((record) => record !== undefined)
    if (records.length === 0) {
      if (existsSync(resolve(cwd, file)) && isTypeOnly(resolve(cwd, file))) continue
      gaps.push({ file, hasRecord: false, lines: [] })
      continue
    }
    const lines = new Set()
    for (const record of records) {
      for (const line of uncoveredLines(record)) lines.add(line)
    }
    gaps.push({ file, hasRecord: true, lines: [...lines].sort((left, right) => left - right) })
  }
  return gaps
}

/**
 * Return changed paths from every worktree group: committed, staged, unstaged,
 * and untracked. The gap report must describe the tree the report identity
 * describes, not only the last commit.
 *
 * @param {string} cwd Repository root.
 * @param {string} base Caller-verified base ref.
 * @returns {string[]} Sorted repository-relative paths.
 */
export function changedWorktreePaths(cwd, base) {
  const scope = collectChangeScope(['--base', base], cwd)
  return normalizePaths(Object.values(scope.paths).flat())
}

/**
 * Return whether the existing layered reports were produced for this exact
 * artifact identity (HEAD, base, diff, and porcelain).
 *
 * @param {{cwd?: string, artifact: object|null}} input Identity and root.
 * @returns {boolean} True when both lanes and the layered sidecar match.
 */
export function reportsMatchArtifact({ cwd = REPO_ROOT, artifact }) {
  if (artifact === null || typeof artifact !== 'object') return false
  try {
    const ref = coverageSources(cwd)[LAYER]
    return !!matchingReports(cwd, ref, artifact)
  } catch {
    return false
  }
}

const LAYER_TIMEOUT_MS = 60 * 60_000

async function runLayeredCoverage({ cwd, base, scheduled, control }) {
  const runId = 'gaps-' + randomUUID()
  claimRun(cwd, runId)
  const env = independentEnvironment(process.env)
  delete env.COVERAGE_GATE_ARTIFACT
  delete env.GITHUB_STEP_SUMMARY
  delete env.DSH_COVERAGE_MERGE_ONLY
  const attemptId = randomUUID()
  const result = await runCoverageChild({
    cwd, runId, gateId: LAYER, attemptId, nested: scheduled ? 'private' : 'standalone',
    args: ['scripts/lanes/coverage-layered.mjs', '--base', base],
    timeout: LAYER_TIMEOUT_MS, control,
    env,
  })
  if (result.status !== 0) throw new Error('layered coverage failed')
  const { browserLaneSha256, ...ref } = readJson(resolve(cwd, '.dsh-cowork/gates', runId, 'layered-ref.json'))
  if (ref.runId !== runId || ref.gateId !== LAYER || ref.attemptId !== attemptId) throw new Error('wrong layered coverage run')
  const { sources } = readCoverage(cwd, ref).meta
  if (sources[UNIT].runId !== runId || sources[BROWSER].runId !== runId || !browserLaneSha256) {
    throw new Error('wrong layered coverage receipt')
  }
  return { status: 0, ref, browserLaneSha256, refs: [sources[UNIT], sources[BROWSER], ref] }
}

function matchingReports(cwd, ref, artifact, pinned) {
  try {
    const layer = readCoverage(cwd, ref)
    if (!sameJson(layer.meta.artifact, artifact)) return null
    const sources = layer.meta.sources
    for (const id of [UNIT, BROWSER]) {
      if (pinned && (!Object.hasOwn(pinned, id) || !pinned[id] || !sameJson(pinned[id], sources[id]))) return null
    }
    const unit = readCoverage(cwd, sources[UNIT])
    const browser = readCoverage(cwd, sources[BROWSER])
    return {
      unitRecords: parseLcov(unit.files['unit.lcov'].toString()),
      browserRecords: parseLcov(browser.files['browser.lcov'].toString()),
      coverageOk: layer.meta.ok,
    }
  } catch {
    return null
  }
}

function gapSources(cwd) {
  try {
    return coverageSources(cwd)
  } catch {
    return {}
  }
}

async function gapReports({ cwd, base, identity, runLayered, authorization, control }) {
  const sources = authorization?.sources ?? gapSources(cwd)
  const reports = sources[LAYER] && matchingReports(cwd, sources[LAYER], identity, sources)
  if (reports) return { reports, reused: true, exitCode: 0 }
  if (authorization?.participates) {
    throw new Error('current layered coverage unavailable')
  }
  const result = await runLayered({ cwd, base, scheduled: !!authorization, control })
  return freshGapReports(cwd, identity, result, authorization)
}

function freshGapReports(cwd, identity, result, authorization) {
  const fresh = matchingReports(cwd, result.ref, identity)
  if (!fresh) throw new Error('coverage reports are not readable for this run')
  return { reports: fresh, reused: false, exitCode: Number.isInteger(result.status) ? result.status : 1,
    publication: authorization ? undefined : result,
  }
}

function shortSha(sha) {
  return typeof sha === 'string' ? sha.slice(0, 12) : 'unknown'
}

/**
 * Collect one gap report, reusing matching layered reports and otherwise
 * running the layered lane before reading them.
 *
 * @param {object} [options]
 * @param {string} options.base Caller-verified base ref.
 * @param {string} [options.cwd] Repository root.
 * @param {object|null} [options.artifact] Precomputed gate artifact (tests).
 * @param {string[]} [options.changedPaths] Precomputed changed paths (tests).
 * @param {string[]|null} [options.surfaceKeys] Precomputed changed surface keys (tests).
 * @param {(input: {cwd: string, base: string}) => Promise<{status: number}>|{status: number}} [options.runLayered]
 *   Coverage runner seam.
 * @returns {Promise<{artifact: object, changedPaths: string[], reused: boolean,
 *   exitCode: number, coverageOk: boolean|null, fileGaps: Array<object>,
 *   missingSurfaces: string[]}>} Gap report.
 */
export async function collectCoverageGaps({
  base,
  cwd = REPO_ROOT,
  artifact = null,
  changedPaths = null,
  surfaceKeys = null,
  runLayered = runLayeredCoverage,
  authorization,
}) {
  const identity = artifact ?? collectGateArtifact(['--base', base], cwd)
  const paths = changedPaths ?? changedWorktreePaths(cwd, base)
  const controlOptions = { timeout: LAYER_TIMEOUT_MS, deadlineNs: authorization?.request?.context?.deadlineNs }
  return withCoverageControl(controlOptions, async control => {
    const result = await gapReports({ cwd, base, identity, runLayered, authorization, control })
    const report = await buildGapReport(cwd, paths, identity, surfaceKeys, result)
    if (report.exitCode === 0 && result.publication?.refs) {
      const { refs, browserLaneSha256 } = result.publication
      await publishStandalone(cwd, refs, browserLaneSha256, control)
    }
    control.signal.throwIfAborted()
    return report
  })
}

async function buildGapReport(cwd, paths, identity, surfaceKeys, { reports, reused, exitCode }) {
  const { unitRecords, browserRecords, coverageOk } = reports
  const manifest = readJson(resolve(cwd, COVERAGE_GAP_PATHS.manifest))
  const surfaces = surfaceKeys ?? await changedSurfaceKeys(paths)
  return {
    artifact: identity,
    changedPaths: paths,
    reused,
    exitCode: coverageOk === false && exitCode === 0 ? 1 : exitCode,
    coverageOk,
    fileGaps: changedFileGaps({ changedPaths: paths, unitRecords, browserRecords, cwd }),
    missingSurfaces: missingManifestCovers(manifest, surfaces),
  }
}

/**
 * Render the two lists in a stable, comment-friendly form.
 *
 * @param {Awaited<ReturnType<typeof collectCoverageGaps>>} report Gap report.
 * @returns {string} Human-readable report.
 */
export function formatCoverageGaps(report) {
  const lines = [
    `coverage gaps: base ${shortSha(report.artifact.resolved?.baseSha)} head ${shortSha(report.artifact.resolved?.headSha)} (${report.reused ? 'reused existing reports' : 'ran layered coverage'})`,
    '',
    'changed uncovered lines:',
  ]
  const gaps = report.fileGaps.filter((gap) => !gap.hasRecord || gap.lines.length > 0)
  if (gaps.length === 0) {
    lines.push('  none')
  } else {
    for (const gap of gaps) {
      lines.push(gap.hasRecord
        ? `  ${gap.file}: ${gap.lines.join(', ')}`
        : `  ${gap.file}: no coverage record`)
    }
  }
  lines.push('', 'changed surfaces missing from tests/e2e/manifest.json covers:')
  if (report.missingSurfaces.length === 0) lines.push('  none')
  else for (const key of report.missingSurfaces) lines.push(`  ${key}`)
  if (report.coverageOk === false) lines.push('', 'coverage gate: red; the layered report still describes the gaps above.')
  return `${lines.join('\n')}\n`
}

/**
 * Emit the rendered gap report to stdout and, when the heavy workflow names
 * one, to `HEAVY_GAP_REPORT` as well.
 *
 * The heavy aggregate runs the gate instead of redirecting a shell command, so
 * the coverage-gap section of the Heavy Comment needs this writer to keep the
 * file the publisher reads. `HEAVY_GAP_REPORT` is unset during a local run.
 *
 * @param {Awaited<ReturnType<typeof collectCoverageGaps>>} report Gap report.
 * @param {{env?: NodeJS.ProcessEnv, stdout?: (text: string) => void,
 *   write?: (path: string, text: string) => void}} [io] Output sinks.
 * @returns {string} The rendered report.
 */
export function emitCoverageGaps(report, { env = process.env, stdout = (text) => process.stdout.write(text), write = writeFileSync } = {}) {
  const text = formatCoverageGaps(report)
  stdout(text)
  const path = env.HEAVY_GAP_REPORT
  if (typeof path === 'string' && path !== '') write(path, text)
  return text
}

async function main() {
  const { values } = parseArgs({
    options: {
      base: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  if (values.help) {
    console.log('usage: npm run coverage:gaps -- --base <verified-base>')
    return
  }
  if (values.base === undefined || values.base.trim() === '') throw new Error('missing required --base <verified-base>')
  const authorization = await claimCoverage(REPO_ROOT, 'coverage-gaps')
  const report = await collectCoverageGaps({ base: values.base, cwd: REPO_ROOT, authorization })
  emitCoverageGaps(report)
  if (report.exitCode !== 0) process.exitCode = report.exitCode
}

runScript(import.meta.url, main, 'coverage-gaps')
