#!/usr/bin/env node
/**
 * Real DSH browser panel lane.
 *
 * Starts a packed host in a throwaway DSH_HOME, creates two temporary
 * workspaces/sessions through the host Remote API, seeds both with deterministic
 * Cowork data, then drives the installed client in one Chromium context.
 *
 * The lane runs the journey modules registered in `tests/browser/scenarios.mjs`
 * against the manifest in `tests/browser/manifest.json`. Every scenario reports
 * named checks through `tests/browser/support/checks.mjs`; the lane compares the
 * recorded names with the module's static ledger, writes `browser-<run>.json`,
 * and fails on a page error, a missing/dynamic check name, a missing host, or a
 * missing browser. `DSH_BROWSER_STRICT=1` turns a missing host or browser into a
 * failure instead of a named skip.
 *
 * Usage:
 *   node scripts/lanes/browser-panel.mjs [--scenario <id>] [--fault <id>] [--json <path>]
 *   node scripts/lanes/browser-panel.mjs --list
 */
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createUserSourceFixture, installSignalCleanup, startDshHost } from '../lib/dsh-host-session.mjs'
import {
  clientCoverageFromEntries,
  clientCoverageLcov,
  comboSectionIndex,
  comboSourceMapUrl,
  coverageNavigationGuard,
  coverageCompletenessFailures,
  pluginBundleEntries,
} from '../lib/client-coverage.mjs'
import { coverageResources, withCoverageControl } from '../../tools/gates/process.mjs'
import { startCoverage, finishCoverage, exportCoverage, publishStandalone, BROWSER } from '../../tools/gates/coverage-bundle.mjs'
import { gateArtifactFromEnv } from './test-coverage.mjs'
import { failurePayload, redactUrl } from '../lib/browser-evidence.mjs'
import {
  handleStartDialog,
  openHostPage,
  reportCliFailure,
  runCli,
  watchPage,
  writePageDiagnostics,
} from '../lib/ui-capture-support.mjs'
import { BROWSER_GREETING, configurePlanRuntimeFixture, seedBrowserProject, seedPlanProject, seedSecondaryProject } from '../../tests/browser/fixtures.mjs'
import { BROWSER_SCENARIO_RUNNERS, engageSession } from '../../tests/browser/scenarios.mjs'
import { BROWSER_FAULTS } from '../../tests/browser/faults.mjs'
import {
  beginCheckRun,
  browserManifestProblems,
  checkNameProblems,
  finishCheckRun,
  mergedTimings,
  scenarioCheckLedger,
} from '../../tests/browser/support/checks.mjs'
import { sanitizeEvidenceText } from '../lib/evidence-sanitize.mjs'
import { artifactIdentity } from '../lib/build-record.mjs'
import { consumerBuild } from '../build/build-artifact.mjs'
import { commandRecord, hashInputs, publishLaneResult } from '../lib/lane-result.mjs'
import { startScriptedModel, text } from '../lib/scripted-model.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const MANIFEST_PATH = resolve(root, 'tests/browser/manifest.json')
let measurementBuild
const COVERAGE_OPTIONS = Object.freeze({ resetOnNavigation: false, reportAnonymousScripts: false })
const STRICT = process.env.DSH_BROWSER_STRICT === '1'
const KEEP = process.env.DSH_BROWSER_KEEP === '1'
const HEADFUL = process.env.DSH_BROWSER_HEADFUL === '1'
const MAX_PAGE_ERRORS = 50
const MAX_CONSOLE_MESSAGES = 100
const MAX_NETWORK_ROWS = 300

/** Keep failure evidence bounded without hiding the most recent events. */
function pushBounded(list, value, limit) {
  list.push(value)
  if (list.length > limit) list.splice(0, list.length - limit)
}

function skipOrFail(message) {
  if (STRICT) throw new Error(message)
  console.log(`SKIP browser-panel: ${message} (set DSH_BROWSER_STRICT=1 to make it fatal)`)
  process.exitCode = 0
}

function sha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

/** Read one repository text file. */
function readText(rel) {
  return readFileSync(resolve(root, rel), 'utf8')
}

/** The browser manifest. */
function readManifest() {
  return JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'))
}

/**
 * The lane contract: manifest and registry must name exactly the same scenarios,
 * every module must declare named checks, and every scenario entry must be
 * complete.
 *
 * @param {object} manifest Parsed `tests/browser/manifest.json`.
 * @returns {{ ledger: Map<string, { names: Map<string, number>, problems: string[] }>, problems: string[] }} Static ledger and contract problems.
 */
function laneContract(manifest) {
  const ledger = scenarioCheckLedger({ scenarios: manifest.scenarios ?? [], readText })
  return {
    ledger: ledger.ledger,
    problems: [...ledger.problems, ...browserManifestProblems(manifest, ledger.ledger), ...registryProblems(manifest)],
  }
}

/**
 * Problems where the executable registry and the manifest disagree.
 *
 * @param {object} manifest Parsed browser manifest.
 * @returns {string[]} Violations.
 */
function registryProblems(manifest) {
  const scenarios = manifest.scenarios ?? []
  const manifestIds = new Set(scenarios.map((scenario) => scenario.id))
  const missing = scenarios
    .filter((scenario) => !BROWSER_SCENARIO_RUNNERS.has(scenario.id))
    .map((scenario) => `browser scenario ${scenario.id}: no executable runner in tests/browser/scenarios.mjs`)
  const extra = [...BROWSER_SCENARIO_RUNNERS.keys()]
    .filter((id) => !manifestIds.has(id))
    .map((id) => `browser runner ${id} has no manifest scenario`)
  return [...missing, ...extra]
}

/** Print the manifest scenarios without booting a host. */
function printScenarioList(manifest) {
  for (const scenario of manifest.scenarios) {
    console.log(`${scenario.id}\t${scenario.phase}\t${scenario.journeys.join(',')}\t${scenario.summary}`)
  }
}

/** The host Remote envelope uses a different args field for the list endpoint. */
function remoteRequest(method, request) {
  const args = method === 'session/list' ? { _request: {} } : { request }
  return {
    type: 'client-request',
    rpcId: randomUUID(),
    method,
    payload: { args },
  }
}

function remoteErrorMessage(method, body) {
  return `${method}: ${JSON.stringify(body?.result?.error ?? body)}`
}

function remoteResult(method, body) {
  if (body?.result?.ok !== true) throw new Error(remoteErrorMessage(method, body))
  return body.result.value
}

async function hostRpc(host, method, request) {
  const response = await fetch(`${host.origin}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: host.cookie,
    },
    body: JSON.stringify(remoteRequest(method, request)),
  })
  return remoteResult(method, await response.json())
}

async function createWorkspaceSession(host, repoPath) {
  mkdirSync(repoPath, { recursive: true })
  const workspace = await hostRpc(host, 'workspace/create', { path: repoPath })
  const session = await hostRpc(host, 'session/create', { workspaceId: workspace.workspace.workspaceId })
  return {
    repoPath,
    workspaceId: workspace.workspace.workspaceId,
    sessionId: session.sessionId,
  }
}

/** The scripted provider model ids the host patch exposes. */
const SCRIPTED_MODELS = Object.freeze([
  '    models:',
  '      - id: deepseek-flash',
  '        name: scripted-browser-flash',
  '        contextWindow: 200000',
  '      - id: deepseek-pro',
  '        name: scripted-browser-pro',
  '        contextWindow: 200000',
])

/** Save the bounded evidence a failed browser run needs for diagnosis. */
async function writeFailureArtifacts({ page, error, pageErrors, consoleMessages, network, coverage, hostLogs }) {
  const runId = `browser-${randomUUID()}`
  const target = resolve(root, '.dsh-cowork', 'browser', runId)
  mkdirSync(target, { recursive: true })
  if (page !== undefined) await writePageDiagnostics(page, target, true)
  const payload = failurePayload({ error, pageErrors, consoleMessages, network, coverage, hostLogs })
  writeFileSync(join(target, 'failure.json'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  return target
}

function coverageSummary(report) {
  return report.files.map(file => file.status === 'blocked'
    ? `${file.file} blocked: ${file.blockedReason}`
    : `${file.file} line ${file.lineCoverage}% function ${file.functionCoverage}%`)
}

async function prepareFixtures(host, primaryRepo, secondaryRepo, emptyRepo) {
  // The secondary and empty workspaces start without sessions; their Sessions
  // are created through the real sidebar action during the switch and
  // empty-project scenarios. The primary Session is created last so it is the
  // one selected when the page opens.
  const secondaryWorkspace = await hostRpc(host, 'workspace/create', { path: secondaryRepo })
  const emptyWorkspace = await hostRpc(host, 'workspace/create', { path: emptyRepo })
  const primaryIdentity = await createWorkspaceSession(host, primaryRepo)
  const primary = await seedBrowserProject(primaryRepo, primaryIdentity.sessionId)
  const fixtures = {
    primary,
    primaryWorkspaceId: primaryIdentity.workspaceId,
    primarySessionId: primaryIdentity.sessionId,
    secondaryWorkspaceId: secondaryWorkspace.workspace.workspaceId,
    emptyWorkspaceId: emptyWorkspace.workspace.workspaceId,
    // The secondary project's master is the primary Session, so the session
    // created in the secondary workspace is a topic session with a real
    // master to navigate back to.
    prepareSecondarySession: async (sessionId) => {
      const secondary = await seedSecondaryProject(secondaryRepo, {
        masterSessionId: fixtures.primarySessionId,
        topicId: sessionId,
      })
      fixtures.secondary = secondary
      return secondary
    },
  }
  return fixtures
}

/** The host a manifest scenario runs against; absent means the legacy superAgent-off host. */
function scenarioHost(scenario) {
  return scenario.host === 'plan' ? 'plan' : 'legacy'
}

/**
 * Prepare the superAgent-on host: one workspace with the seeded plan project
 * and one empty workspace for the plan page's no-plan state.
 */
async function preparePlanFixtures(host, planRepo, planEmptyRepo) {
  const emptyWorkspace = await hostRpc(host, 'workspace/create', { path: planEmptyRepo })
  const primaryIdentity = await createWorkspaceSession(host, planRepo)
  const primary = await seedPlanProject(planRepo, { sessionId: primaryIdentity.sessionId })
  return {
    primary,
    primaryWorkspaceId: primaryIdentity.workspaceId,
    primarySessionId: primaryIdentity.sessionId,
    emptyWorkspaceId: emptyWorkspace.workspace.workspaceId,
  }
}

async function openBrowserPage(chromium, host, state, panelTestId) {
  const context = await chromium.newContext({
    locale: 'zh-CN',
    viewport: { width: 1440, height: 1000 },
    timezoneId: 'Asia/Shanghai',
  })
  const page = await context.newPage()
  // The host opens a keyless "开始使用" dialog on several first-use surfaces.
  // Playwright runs this handler whenever that dialog blocks another action.
  await handleStartDialog(page)
  watchPage(page, {
    onPageError: (message) => { pushBounded(state.pageErrors, message, MAX_PAGE_ERRORS) },
    onConsole: (type, text) => { pushBounded(state.consoleMessages, { type, text }, MAX_CONSOLE_MESSAGES) },
  })
  page.on('response', (response) => {
    const row = {
      method: response.request().method(),
      url: redactUrl(response.url()),
      status: response.status(),
    }
    pushBounded(state.network, row, MAX_NETWORK_ROWS)
    if (row.status >= 400) pushBounded(state.networkErrors, row, MAX_NETWORK_ROWS)
  })
  if (panelTestId === 'plan-panel') await configurePlanRuntimeFixture(page)
  await page.coverage.startJSCoverage(COVERAGE_OPTIONS)
  return openHostPage(page, host, 15_000, panelTestId)
}

async function servedSourceMap(host, servedMapUrl) {
  const response = await fetch(servedMapUrl, { headers: { cookie: host.cookie } })
  if (!response.ok) throw new Error(`the host combo source map returned ${response.status}`)
  return response.json()
}

function mappedCoverageReport({ entries, sectionIndex, sourceMapPayload, sourceMaps }) {
  const report = clientCoverageFromEntries({
    entries,
    sourceMapPayload,
    sourceMaps,
    repoRoot: root,
    mapDirectory: resolve(measurementBuild.packageRoot, 'lib'),
    sectionIndex,
  })
  const completeness = coverageCompletenessFailures(report)
  if (completeness.length > 0) {
    throw new Error(`browser coverage completeness failed: ${completeness.join('; ')}`)
  }
  return report
}

function gitState() {
  const status = spawnSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).stdout.trim()
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim()
  return {
    head,
    dirty: status !== '',
    gitStatus: status === '' ? [] : status.split('\n').slice(0, 100),
  }
}

function coverageArtifact({ host, probe, servedMapUrl }) {
  return {
    ...gitState(),
    gateArtifact: gateArtifactFromEnv(),
    generatedAt: new Date().toISOString(),
    pluginVersion: host.packageJson.version,
    playwrightVersion: host.packageJson.devDependencies?.playwright ?? 'unknown',
    dshVersion: probe.stdout.trim(),
    clientSha256: sha256(resolve(measurementBuild.packageRoot, 'lib/client.js')),
    mapSha256: sha256(resolve(measurementBuild.packageRoot, 'lib/client.js.map')),
    servedMapUrl,
    build: { ...artifactIdentity(measurementBuild.record), generation: measurementBuild.record.generation },
  }
}

// A standalone strict run needs a clean tree. The layered gate binds the exact
// dirty tree through COVERAGE_GATE_ARTIFACT, so it can judge uncommitted work.
function assertStrictEvidence(artifact) {
  if (STRICT && artifact.dirty && artifact.gateArtifact === null) {
    throw new Error('browser lane requires a clean worktree before standalone strict evidence')
  }
}

function coverageOutput(artifact, report) {
  return {
    formatVersion: 1,
    artifact,
    policy: {
      gate: 'report-only',
      branchMetric: 'not reported by precise coverage',
      tsxOwner: 'browser',
      tsOwner: 'node-test-coverage',
    },
    summary: coverageSummary(report),
    ...report,
  }
}

let coverageAttempt

function writeCoverageFiles(output, report) {
  writeFileSync(resolve(coverageAttempt.dir, 'client.json'), `${JSON.stringify(output, null, 2)}\n`, 'utf8')
  writeFileSync(resolve(coverageAttempt.dir, 'browser.lcov'), clientCoverageLcov(report), 'utf8')
}

/** Print the per-file coverage lines only in detail mode. */
function printCoverageDetail(output, detail) {
  if (!detail) return
  for (const line of output.summary) console.log(`  ${line}`)
}

/** Print the saved summary path only in detail mode. */
function printSummaryPath(detail, summaryPath) {
  if (detail) console.log(`  summary: ${summaryPath}`)
}

function reportCoverageResult(output, report, artifact, detail) {
  const counted = report.files.filter(file => file.status === 'counted').length
  console.log(
    `PASS browser-panel: ${counted} counted client files, ${report.files.length} reported`
    + `${artifact.dirty ? ' (dirty worktree)' : ''}`,
  )
  printCoverageDetail(output, detail)
  if (!KEEP) return
  const target = resolve(root, '.dsh-cowork', 'browser', `browser-${randomUUID()}`)
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'summary.json'), `${JSON.stringify(output, null, 2)}\n`, 'utf8')
  console.log(`  kept summary: ${target}`)
}

async function publishCoverage({ host, planHost, probe, entries, detail }) {
  const bundleEntries = pluginBundleEntries(entries)
  const first = bundleEntries[0]
  if (first === undefined) throw new Error('the plugin client bundle was not present in JSCoverage')
  const sourceMaps = new Map()
  for (const url of new Set(bundleEntries.map((entry) => entry.url))) {
    const origin = new URL(url).origin
    const owner = [host, planHost].find((candidate) => candidate?.origin === origin)
    const mapUrl = comboSourceMapUrl(url)
    if (owner === undefined || mapUrl === null) throw new Error('browser coverage entry has no host combo source map')
    sourceMaps.set(url, await servedSourceMap(owner, mapUrl))
  }
  const servedMapUrl = comboSourceMapUrl(first.url)
  const sectionIndex = comboSectionIndex(first.url)
  const sourceMapPayload = sourceMaps.get(first.url)
  const report = mappedCoverageReport({ entries: bundleEntries, sectionIndex, sourceMapPayload, sourceMaps })
  const artifact = coverageArtifact({ host, probe, servedMapUrl })
  assertStrictEvidence(artifact)
  const output = coverageOutput(artifact, report)
  writeCoverageFiles(output, report)
  reportCoverageResult(output, report, artifact, detail)
  return report
}

function dshProbe(dsh) {
  const probe = spawnSync(dsh, ['--version'], { encoding: 'utf8', timeout: 15_000 })
  return probe.error !== undefined || probe.status !== 0 ? null : probe
}

async function loadChromium() {
  let playwright
  try {
    playwright = await import('playwright')
  } catch {
    return {
      chromium: null,
      reason: 'playwright is not installed; run npm ci && npx playwright install chromium',
    }
  }
  const executable = playwright.chromium.executablePath()
  if (!existsSync(executable)) {
    return {
      chromium: null,
      reason: `Chromium is not installed at ${executable}; run npx playwright install chromium`,
    }
  }
  return { chromium: playwright.chromium, reason: null }
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Own every resource one lane start creates so a setup failure still closes
 * the browser and stops each started host process group.
 *
 * @param {string} laneRoot Temporary directory owned by the lane.
 * @returns {{laneRoot: string, model?: object, host?: object, planHost?: object, browser?: object, dispose: () => Promise<void>}} Tracked resources.
 */
export function createLaneResources(laneRoot) {
  const resources = { laneRoot, disposed: null }
  resources.dispose = () => {
    if (resources.disposed === null) resources.disposed = disposeLaneResources(resources)
    return resources.disposed
  }
  return resources
}

const CLEANUP_POLL_MS = 25
const BROWSER_KILL_WAIT_MS = 1_000
const BROWSER_CLOSE_TIMEOUT_MS = 5_000
const CHROMIUM_NAME = /^(?:chromium|chromium-browser|chrome|google-chrome|chrome-headless-shell|chrome-headless|headless_shell)$/u
const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms))

function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

function processGroupAlive(pid) {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

function isPositivePid(value) {
  return Number.isSafeInteger(value) && value > 0
}

/**
 * Read one process identity without logging it.
 *
 * Linux exposes the full command line in `/proc/<pid>/cmdline` and the
 * (possibly 15-character-truncated) comm in `/proc/<pid>/comm`; macOS has no
 * `/proc`, so it falls back to `pgrep -l -f`, which prints the command line on
 * that platform. On Linux a pgrep fallback only yields the truncated comm, so
 * the name matcher accepts the truncated headless-shell comm as well.
 */
function processIdentityOf(pid) {
  try {
    const comm = readFileSync(`/proc/${String(pid)}/comm`, 'utf8').trim()
    const commandLine = readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8')
      .split('\0')
      .filter((part) => part !== '')
      .join(' ')
    return { comm, commandLine }
  } catch {
    // macOS has no /proc; fall through to pgrep.
  }
  const result = spawnSync('pgrep', ['-l', '-f', '.'], { encoding: 'utf8' })
  if (result.error !== undefined || result.status !== 0) return { comm: '', commandLine: '' }
  const prefix = `${String(pid)} `
  const line = String(result.stdout ?? '').split('\n').find((entry) => entry.startsWith(prefix))
  return line === undefined ? { comm: '', commandLine: '' } : { comm: '', commandLine: line.slice(prefix.length) }
}

function childPidsOf(parentPid) {
  const result = spawnSync('pgrep', ['-P', String(parentPid)], { encoding: 'utf8' })
  if (result.error !== undefined || result.status !== 0) return []
  return String(result.stdout ?? '').split('\n')
    .map((line) => Number(line.trim()))
    .filter(isPositivePid)
}

function executableNameOf(commandLine) {
  const token = commandLine.trim().split(/\s+/u)[0] ?? ''
  return token.replace(/^['"]|['"]$/gu, '').split(/[\\/]/u).pop()?.toLowerCase() ?? ''
}

function isChromiumIdentity({ comm, commandLine }) {
  const name = comm.toLowerCase()
  return CHROMIUM_NAME.test(name) || CHROMIUM_NAME.test(executableNameOf(commandLine))
}

function directBrowserPid(browser) {
  try {
    return isPositivePid(browser.pid) ? browser.pid : null
  } catch {
    return null
  }
}

/** Find the Chromium process launched by this lane as a descendant of this process. */
function discoverChromiumPid() {
  const queue = childPidsOf(process.pid)
  const seen = new Set()
  while (queue.length > 0) {
    const pid = queue.shift()
    if (seen.has(pid)) continue
    seen.add(pid)
    if (isChromiumProcess(pid)) return pid
    queue.push(...childPidsOf(pid))
  }
  return null
}

/** Best-effort Chromium pid from the explicit handle or the lane's process tree. */
function browserProcessPid(browser) {
  return directBrowserPid(browser) ?? discoverChromiumPid()
}

/** Whether `pid` belongs to a Chromium process; reads the OS process table, never logs it. */
function isChromiumProcess(pid) {
  return isChromiumIdentity(processIdentityOf(pid))
}

/** Signal a Chromium pid and its group; null when a signal unexpectedly fails. */
function signalBrowserGroup(pid) {
  let signalled = false
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, 'SIGKILL')
      signalled = true
    } catch (error) {
      if (error.code !== 'ESRCH') return null
    }
  }
  return signalled
}

/** Wait for the whole Chromium process group to empty after SIGKILL. */
async function waitForBrowserGroupExit(pid) {
  const deadline = Date.now() + BROWSER_KILL_WAIT_MS
  while (Date.now() < deadline) {
    if (!processGroupAlive(pid)) return true
    await delay(CLEANUP_POLL_MS)
  }
  return !processGroupAlive(pid)
}

/** Force-terminate Chromium's process group after a failed graceful close. */
async function forceKillBrowser(browser) {
  const pid = browserProcessPid(browser)
  if (pid === null) return false
  if (!processGroupAlive(pid) && !processAlive(pid)) return true
  if (!isChromiumProcess(pid)) return false
  const signalled = signalBrowserGroup(pid)
  if (signalled === null) return false
  return signalled ? waitForBrowserGroupExit(pid) : !processGroupAlive(pid)
}

async function closeResource(label, close, errors) {
  try {
    await close()
  } catch (error) {
    errors.push({ message: `${label}: ${errorText(error)}`, fatal: false })
  }
}

function timeoutAfter(promise, ms, message) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

async function closeBrowserResource(browser, errors, owner) {
  try {
    const close = async () => {
      try {
        if (owner) await timeoutAfter(owner.beforeClose(browser), BROWSER_KILL_WAIT_MS, 'browser ownership unconfirmed')
      }
      finally { await browser.close() }
    }
    await timeoutAfter(close(), BROWSER_CLOSE_TIMEOUT_MS, `browser.close timed out after ${String(BROWSER_CLOSE_TIMEOUT_MS)}ms`)
    if (owner) await owner.closed()
  } catch (error) {
    const forced = owner ? false : await forceKillBrowser(browser)
    const outcome = forced ? 'force-terminated the browser process group' : 'failed to force-terminate the browser process'
    errors.push({ message: `browser: ${errorText(error)}; ${outcome}`, fatal: !forced })
  } finally {
    owner?.dispose()
  }
}

async function closeLaunchedBrowser(resources, errors) {
  const browser = resources.browser ?? await resources.launch.catch(() => null)
  if (browser) await closeBrowserResource(browser, errors, resources.owner?.browser)
}

async function disposeLaneResources(resources) {
  const errors = []
  const tasks = []
  if (resources.browser || resources.launch) tasks.push(closeLaunchedBrowser(resources, errors))
  if (resources.host !== undefined) tasks.push(closeResource('host', () => resources.host.stop(), errors))
  if (resources.planHost !== undefined) tasks.push(closeResource('plan host', () => resources.planHost.stop(), errors))
  if (resources.model !== undefined) tasks.push(closeResource('model', () => resources.model.close(), errors))
  await Promise.all(tasks)
  rmSync(resources.laneRoot, { recursive: true, force: true })
  if (errors.length > 0) {
    for (const error of errors) console.error(`WARN browser-panel cleanup: ${error.message}`)
    if (errors.some((error) => error.fatal)) process.exitCode = 1
  }
}

async function reportLaneFailure({ page, error, pageErrors, consoleMessages, network, coverage, host, planHost }) {
  const target = await writeFailureArtifacts({
    page,
    error,
    pageErrors,
    consoleMessages,
    network,
    coverage,
    hostLogs: [host?.logTail?.(), planHost?.logTail?.()].filter((text) => typeof text === 'string' && text !== '').join('\n--- plan host ---\n'),
  })
  console.error(`FAIL browser-panel: ${errorText(error)}`)
  console.error(`  evidence: ${target}`)
  process.exitCode = 1
}

/** One scenario's recorded checks, duration, and static-ledger comparison. */
async function runScenarioEntry(entry, page, fixtures, ledger) {
  const declared = ledger.get(entry.id) ?? { names: new Map(), problems: [] }
  const record = beginCheckRun(entry.id)
  const startedAt = Date.now()
  let error
  let run
  try {
    await entry.run(page, fixtures)
  } catch (caught) {
    error = caught
  } finally {
    run = finishCheckRun()
  }
  return {
    id: entry.id,
    phase: entry.phase,
    checks: run.checks,
    timings: run.timings,
    durationMs: Date.now() - startedAt,
    error,
    problems: checkNameProblems(declared, run.checks.map((check) => check.name)),
  }
}

/** The lane identity recorded in the run file. */
function laneIdentity({ host, probe }) {
  return {
    ...gitState(),
    gateArtifact: gateArtifactFromEnv(),
    generatedAt: new Date().toISOString(),
    pluginVersion: host?.packageJson?.version ?? 'unknown',
    dshVersion: probe.stdout.trim(),
    nodeVersion: process.version,
  }
}

/** Compose the machine-readable run summary. */
function runSummary({ identity, scenarios, state, coverageReport }) {
  return {
    formatVersion: 1,
    command: 'node scripts/lanes/browser-panel.mjs',
    artifact: identity,
    scenarios: scenarios.map((scenario) => ({
      id: scenario.id,
      phase: scenario.phase,
      durationMs: scenario.durationMs,
      checks: scenario.checks,
      problems: scenario.problems,
    })),
    timings: mergedTimings(scenarios),
    pageErrors: state.pageErrors.map(sanitizeEvidenceText),
    networkErrors: state.networkErrors.map((row) => ({ ...row, url: sanitizeEvidenceText(row.url) })),
    coverage: coverageReport === undefined ? null : { summary: coverageSummary(coverageReport), files: coverageReport.files },
  }
}

/** Write the run summary next to the lane's runtime data and to `--json`. */
function writeRunSummary(summary, jsonPath) {
  const directory = resolve(root, '.dsh-cowork', 'browser')
  mkdirSync(directory, { recursive: true })
  const defaultPath = join(directory, `browser-${randomUUID()}.json`)
  writeFileSync(defaultPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  if (jsonPath !== undefined) {
    mkdirSync(dirname(resolve(root, jsonPath)), { recursive: true })
    writeFileSync(resolve(root, jsonPath), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  }
  return defaultPath
}

/** Whether one scenario's checks passed and its static ledger matched. */
function scenarioProblems(scenario) {
  const problems = [...scenario.problems]
  for (const check of scenario.checks) {
    if (!check.passed) problems.push(`check ${JSON.stringify(check.name)} failed: ${check.detail}`)
  }
  if (scenario.error !== undefined) problems.push(errorText(scenario.error))
  return problems
}

/** The scripted provider patch entries both hosts share. */
function scriptedEntries(model) {
  return [
    '- id: llm-deepseek',
    '  config:',
    `    baseURL: ${model.origin}`,
    ...SCRIPTED_MODELS,
    '- id: session-title-llm',
    '  disabled: true',
  ]
}

/** Start the scripted model, temporary hosts, and Chromium pages. */
async function startLane({ chromium, primaryRepo, secondaryRepo, emptyRepo, planRepo, planEmptyRepo, state, withPlan, resources, deps = {} }) {
  const startHost = deps.startHost ?? startDshHost
  const startModel = deps.startModel ?? startScriptedModel
  const model = await startModel()
  model.setHandler(({ prompt }) => text(`收到：${prompt}`))
  resources.model = model
  const host = await startHost({
    build: measurementBuild,
    patchRepoPath: primaryRepo,
    cwd: primaryRepo,
    profileName: 'cowork-browser',
    ownership: resources.owner?.host('host'), signal: resources.control?.signal,
    prefix: 'cowork-browser-host-',
    fixturePackageRoot: createUserSourceFixture(resources.laneRoot),
    env: { DEEPSEEK_API_KEY: 'browser-scripted-key' },
    patchOptions: { extraEntries: scriptedEntries(model) },
  })
  resources.host = host
  const fixtures = await prepareFixtures(host, primaryRepo, secondaryRepo, emptyRepo)
  let planHost
  let planFixtures
  if (withPlan) {
    planHost = await startHost({
      build: measurementBuild,
      patchRepoPath: planRepo,
      cwd: planRepo,
      profileName: 'cowork-browser-plan',
      ownership: resources.owner?.host('planHost'), signal: resources.control?.signal,
      prefix: 'cowork-browser-plan-host-',
      env: { DEEPSEEK_API_KEY: 'browser-scripted-key' },
      patchOptions: { superAgent: true, extraEntries: scriptedEntries(model) },
    })
    resources.planHost = planHost
    planFixtures = await preparePlanFixtures(planHost, planRepo, planEmptyRepo)
  }
  await resources.owner?.browser.reserve()
  resources.control?.signal.throwIfAborted()
  const launch = () => chromium.launch({ headless: !HEADFUL })
  if (resources.owner) resources.launch = resources.owner.browser.launch(launch)
  const browser = await (resources.launch ?? launch())
  resources.browser = browser
  await resources.owner?.browser.start(browser)
  resources.control?.signal.throwIfAborted()
  const page = await openBrowserPage(browser, host, state)
  // A blank Session renders no conversation views (and no view tabs); the
  // lane starts the primary Session once so the work-item tab has a home.
  await engageSession(page, BROWSER_GREETING)
  let planPage
  if (withPlan) {
    planPage = await openBrowserPage(browser, planHost, state, 'plan-panel')
    await engageSession(planPage, '计划浏览器 lane 开始会话')
  }
  return { model, host, planHost, browser, page, planPage, fixtures, planFixtures }
}

/**
 * Run every manifest scenario in the full lane, with the two coverage phases.
 *
 * A failing scenario stops the phase; the run file keeps every scenario that
 * ran, and the caller reports the first failure with its failure artifacts.
 *
 * @returns {Promise<{ scenarios: object[], coverageReport: object|undefined, failure: Error|null }>}
 */
async function runPlanBeforeReload({ planEntries, planPage, planFixtures, ledger, scenarios }) {
  if (planEntries.length === 0) return { coverageEntries: [], failure: null }
  if (planPage === undefined) throw new Error('manifest declares plan scenarios but the plan host was not started')
  const planGuard = coverageNavigationGuard(planPage)
  const planResult = await runPhase(planEntries, planPage, planFixtures, ledger)
  scenarios.push(...planResult.scenarios)
  const coverageEntries = await planPage.coverage.stopJSCoverage()
  planGuard.assertFirstEmpty()
  return { coverageEntries, failure: planResult.failure }
}

async function runFullLane({ page, planPage, fixtures, planFixtures, host, planHost, probe, manifest, ledger, state, options }) {
  const guard = coverageNavigationGuard(page)
  const first = await runPhase(laneEntries(manifest, 'before-reload', 'legacy'), page, fixtures, ledger)
  const legacyFirstEntries = await page.coverage.stopJSCoverage()
  guard.assertFirstEmpty()
  if (first.failure !== null) return { scenarios: first.scenarios, coverageReport: undefined, failure: first.failure }

  const scenarios = [...first.scenarios]
  const planEntries = laneEntries(manifest, 'before-reload', 'plan')
  const planResult = await runPlanBeforeReload({ planEntries, planPage, planFixtures, ledger, scenarios })
  if (planResult.failure !== null) return { scenarios, coverageReport: undefined, failure: planResult.failure }
  return runAfterReloadPhase({
    page,
    fixtures,
    host,
    planHost,
    probe,
    ledger,
    state,
    guard,
    coverageEntries: legacyFirstEntries.concat(planResult.coverageEntries),
    scenarios,
    entries: laneEntries(manifest, 'after-reload', 'legacy'),
    detail: options.detail,
  })
}

/**
 * One phase's scenarios; a failing scenario stops the phase.
 *
 * @returns {Promise<{ scenarios: object[], failure: Error|null }>} The phase result.
 */
async function runPhase(entries, page, fixtures, ledger) {
  const scenarios = []
  for (const entry of entries) {
    const scenario = await runScenarioEntry(entry, page, fixtures, ledger)
    scenarios.push(scenario)
    const problems = scenarioProblems(scenario)
    if (problems.length > 0) {
      return { scenarios, failure: new Error(`scenario ${scenario.id}: ${problems.join('; ')}`) }
    }
  }
  return { scenarios, failure: null }
}

/**
 * The reload phase: collect its coverage phase, then judge page errors and
 * publish the coverage artifact only when both phases were clean.
 *
 * @returns {Promise<{ scenarios: object[], coverageReport: object|undefined, failure: Error|null }>} The lane outcome.
 */
async function runAfterReloadPhase({ page, fixtures, host, planHost, probe, ledger, state, guard, coverageEntries, scenarios, entries, detail }) {
  await page.coverage.startJSCoverage(COVERAGE_OPTIONS)
  guard.enterSecond()
  const second = await runPhase(entries, page, fixtures, ledger)
  const collected = coverageEntries.concat(await page.coverage.stopJSCoverage())
  guard.assertSecondReloadOnly()
  const all = [...scenarios, ...second.scenarios]
  if (second.failure !== null) return { scenarios: all, coverageReport: undefined, failure: second.failure }
  if (state.pageErrors.length > 0) return { scenarios: all, coverageReport: undefined, failure: new Error(`page errors: ${state.pageErrors.join(' | ')}`) }
  return { scenarios: all, coverageReport: await publishCoverage({ host, planHost, probe, entries: collected, detail }), failure: null }
}

/** The manifest scenarios for one phase, paired with their executable runner. */
function laneEntries(manifest, phase, host = 'legacy') {
  return manifest.scenarios
    .filter((scenario) => scenario.phase === phase && scenarioHost(scenario) === host)
    .map((scenario) => ({ id: scenario.id, phase: scenario.phase, run: BROWSER_SCENARIO_RUNNERS.get(scenario.id) }))
}

/** Run one selected scenario, optionally with a fault installed first. */
function targetedLaneTarget({ page, planPage, fixtures, planFixtures, target }) {
  if (scenarioHost(target) === 'plan') return { page: planPage, fixtures: planFixtures }
  return { page, fixtures }
}

async function runTargetedLane({ page, planPage, fixtures, planFixtures, ledger, target, fault, state }) {
  const targetLane = targetedLaneTarget({ page, planPage, fixtures, planFixtures, target })
  if (targetLane.page === undefined) throw new Error(`scenario ${target.id} needs the plan host but it was not started`)
  if (fault !== undefined) await fault.configure(targetLane.page)
  const scenario = await runScenarioEntry(target, targetLane.page, targetLane.fixtures, ledger)
  return { scenario }
}

/** The three throwaway repositories one lane run needs. */
function laneDirectories(prefix) {
  const laneRoot = mkdtempSync(join(tmpdir(), prefix))
  const primaryRepo = join(laneRoot, 'primary-repo')
  const secondaryRepo = join(laneRoot, 'secondary-repo')
  const emptyRepo = join(laneRoot, 'empty-repo')
  const planRepo = join(laneRoot, 'plan-repo')
  const planEmptyRepo = join(laneRoot, 'plan-empty-repo')
  for (const repo of [primaryRepo, secondaryRepo, emptyRepo, planRepo, planEmptyRepo]) mkdirSync(repo, { recursive: true })
  return { laneRoot, primaryRepo, secondaryRepo, emptyRepo, planRepo, planEmptyRepo }
}

/** A fresh bounded page/network evidence state. */
function emptyState() {
  return { pageErrors: [], consoleMessages: [], network: [], networkErrors: [] }
}

/**
 * Write the full lane's successful summary as the browser lane result.
 *
 * Targeted and faulted runs are diagnostics for reproductions and negative
 * controls; their partial results never overwrite the full evidence lane.
 *
 * @param {object} summary Full-lane run summary.
 * @returns {void}
 */
async function writeFullLaneResult(summary) {
  const bundle = finishCoverage(coverageAttempt)
  await publishLaneResult({
    runId: bundle.ref.runId,
    cwd: root,
    gateId: 'test-browser',
    command: commandRecord({ cwd: root, envPrefix: STRICT ? ['DSH_BROWSER_STRICT=1'] : [] }),
    results: { ...summary, coverageRef: bundle.ref },
    inputsSha256: hashInputs(root, ['package.json', 'tests/browser/manifest.json']),
  }, measurementBuild)
  if (!coverageAttempt.nested) {
    exportCoverage(root, bundle)
    if (!coverageAttempt.scheduled) await publishStandalone(root, [bundle.ref])
  }
}

/** The compact scenario/check counts one full or targeted run reports. */
function scenarioCheckCounts(scenarios) {
  const checks = scenarios.flatMap((scenario) => scenario.checks)
  const passed = checks.filter((check) => check.passed === true).length
  return { scenarios: scenarios.length, checks: checks.length, passed, failed: checks.length - passed }
}

/** Print the compact result counts; `--detail` adds one line per scenario. */
function reportScenarioCounts(summary, options) {
  const counts = scenarioCheckCounts(summary.scenarios)
  console.log(
    `browser-panel: ${String(counts.scenarios)} scenarios, ${String(counts.checks)} named checks: `
      + `${String(counts.passed)} passed, ${String(counts.failed)} failed`,
  )
  if (!options.detail) return
  for (const scenario of summary.scenarios) {
    const scenarioCounts = scenarioCheckCounts([scenario])
    console.log(`  ${scenario.id}: ${String(scenarioCounts.passed)}/${String(scenarioCounts.checks)} checks passed`)
  }
}

/** Write the full lane's run file and report its failure, if it had one. */
async function reportFullOutcome({ started, probe, options, outcome, state }) {
  const summary = runSummary({ identity: laneIdentity({ host: started.host, probe }), scenarios: outcome.scenarios, state, coverageReport: outcome.coverageReport })
  const summaryPath = writeRunSummary(summary, options.json)
  reportScenarioCounts(summary, options)
  if (outcome.failure !== null) {
    await reportLaneFailure({ page: started.page, error: outcome.failure, ...state, coverage: [], host: started.host, planHost: started.planHost })
    return
  }
  await writeFullLaneResult(summary)
  printSummaryPath(options.detail, summaryPath)
}

/** Write the setup-failure run file for a full lane. */
async function reportFullFailure({ started, probe, options, state, error }) {
  const summary = runSummary({ identity: laneIdentity({ host: started.host, probe }), scenarios: [], state, coverageReport: undefined })
  writeRunSummary(summary, options.json)
  await reportLaneFailure({ page: started.page, error, ...state, coverage: [], host: started.host, planHost: started.planHost })
}

/** Turn a full-lane exception into a failure record, or rethrow a setup failure. */
async function handleFullFailure({ started, probe, options, state, error }) {
  if (started === undefined) throw error
  await reportFullFailure({ started, probe, options, state, error })
}

/** The full-lane runner: setup, journeys, coverage, and the run file. */
function manifestNeedsPlan(manifest) {
  return manifest.scenarios.some((scenario) => scenarioHost(scenario) === 'plan')
}

async function fullLane({ chromium, directories, resources, probe, manifest, ledger, options, deps }) {
  const state = emptyState()
  let started
  try {
    const withPlan = manifestNeedsPlan(manifest)
    started = await startLane({ chromium, ...directories, state, withPlan, resources, deps })
    const outcome = await runFullLane({ ...started, probe, manifest, ledger, state, options })
    await reportFullOutcome({ started, probe, options, outcome, state })
  } catch (error) {
    await handleFullFailure({ started, probe, options, state, error })
  }
}

/** Write the targeted run file, then apply the fault or normal verdict. */
function reportTargetedOutcome({ started, probe, options, fault, scenario, state }) {
  const summary = runSummary({ identity: laneIdentity({ host: started.host, probe }), scenarios: [scenario], state, coverageReport: undefined })
  const summaryPath = writeRunSummary(summary, options.json)
  printSummaryPath(options.detail, summaryPath)
  if (fault !== undefined) return reportFaultOutcome({ fault, scenario })
  if (state.pageErrors.length > 0) throw new Error(`page errors: ${state.pageErrors.join(' | ')}`)
  const problems = scenarioProblems(scenario)
  if (problems.length > 0) throw new Error(`scenario ${scenario.id}: ${problems.join('; ')}`)
  console.log(`PASS browser-panel: ${scenario.id} (${scenario.checks.length} named checks)`)
}

/** Report a targeted run's exception without masking a failed fault control. */
function reportTargetedError({ fault, error }) {
  if (fault === undefined) return false
  reportCliFailure(`browser fault ${fault.id}`, error)
  return true
}

/** Turn a targeted exception into a fault verdict, a failure record, or a rethrow. */
async function handleTargetedFailure({ fault, started, error, state, page }) {
  if (reportTargetedError({ fault, error })) return
  if (started === undefined) throw error
  await reportLaneFailure({ page: page ?? started.page, error, ...state, coverage: [], host: started.host, planHost: started.planHost })
}

/** The targeted runner used by reproductions and negative controls. */
function needsPlanHost(target) {
  return target !== undefined && scenarioHost(target) === 'plan'
}

function failedTargetPage(started) {
  if (started === undefined) return undefined
  if (started.planPage !== undefined) return started.planPage
  return started.page
}

async function targetedLane({ chromium, directories, resources, probe, manifest, ledger, target, fault, options, deps }) {
  const state = emptyState()
  let started
  try {
    const withPlan = needsPlanHost(target)
    started = await startLane({ chromium, ...directories, state, withPlan, resources, deps })
    const { scenario } = await runTargetedLane({
      page: started.page,
      planPage: started.planPage,
      fixtures: started.fixtures,
      planFixtures: started.planFixtures,
      ledger,
      target,
      fault,
      state,
    })
    reportTargetedOutcome({ started, probe, options, fault, scenario, state })
  } catch (error) {
    await handleTargetedFailure({ fault, started, error, state, page: failedTargetPage(started) })
  }
}

/** Print the negative-control outcome for one faulted scenario. */
function reportFaultOutcome({ fault, scenario }) {
  const named = scenario.checks.find((check) => check.name === fault.check)
  if (named !== undefined && named.passed === false) {
    console.log(`EXPECTED-FAILURE ${fault.scenario}: ${fault.check}`)
    process.exitCode = 1
    return
  }
  const detail = named === undefined ? 'the named check never ran' : 'the named check passed'
  console.error(`FAIL browser fault ${fault.id}: ${detail}`)
  process.exitCode = 1
}

/**
 * The manifest scenario one id selects, refusing an after-reload module that
 * cannot stand without the reload phase.
 */
function manifestTarget(manifest, id) {
  const scenario = manifest.scenarios.find((entry) => entry.id === id)
  if (scenario === undefined) throw new Error(`unknown browser scenario ${id}`)
  if (scenario.phase === 'after-reload') {
    throw new Error(`browser scenario ${scenario.id} runs after the page reload and needs the full lane; --scenario cannot stand it alone`)
  }
  return { ...scenario, run: BROWSER_SCENARIO_RUNNERS.get(scenario.id) }
}

/** The `--fault` target. */
function faultTarget(manifest, faultId) {
  const fault = BROWSER_FAULTS.get(faultId)
  if (fault === undefined) throw new Error(`unknown browser fault ${faultId}`)
  return { fault, target: manifestTarget(manifest, fault.scenario) }
}

/** The `--scenario` target, or an empty selection. */
function scenarioSelection(manifest, options) {
  if (options.scenario === undefined) return {}
  return { target: manifestTarget(manifest, options.scenario) }
}

/** Resolve the `--scenario`/`--fault` target and reject bad combinations. */
function selectTarget(manifest, options) {
  if (options.scenario !== undefined && options.fault !== undefined) throw new Error('--scenario and --fault are separate modes')
  if (options.fault !== undefined) return faultTarget(manifest, options.fault)
  return scenarioSelection(manifest, options)
}

/**
 * Run one browser lane under a single owner that closes every resource on
 * normal exit, failure, and SIGINT/SIGTERM.
 *
 * @param {object} input Lane inputs and optional `deps` for failure-path tests.
 * @returns {Promise<void>}
 */
export async function runBrowserLane({ chromium, probe, manifest, ledger, options, deps = {}, control }) {
  const { fault, target } = selectTarget(manifest, options)
  const targeted = fault !== undefined || target !== undefined
  const directories = laneDirectories(targeted ? 'cowork-browser-target-' : 'cowork-browser-lane-')
  const resources = createLaneResources(directories.laneRoot)
  if (control) {
    resources.control = control
    resources.owner = coverageResources(coverageAttempt, control)
  }
  const uninstall = installSignalCleanup(() => resources.dispose(), { signal: control?.signal })
  try {
    if (targeted) {
      await targetedLane({ chromium, directories, resources, probe, manifest, ledger, target, fault, options, deps })
    } else {
      await fullLane({ chromium, directories, resources, probe, manifest, ledger, options, deps })
    }
  } finally {
    uninstall()
    await resources.dispose()
  }
}

/** Parse the lane's command-line switches. */
function parseLaneOptions() {
  const { values } = parseArgs({
    options: {
      scenario: { type: 'string' },
      fault: { type: 'string' },
      json: { type: 'string' },
      list: { type: 'boolean', default: false },
      detail: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  return values
}

function printUsage() {
  console.log('usage: node scripts/lanes/browser-panel.mjs [--scenario <id>] [--fault <id>] [--json <path>] [--detail]')
  console.log('       node scripts/lanes/browser-panel.mjs --list')
}

/** Report contract violations and say whether the lane may continue. */
function contractAccepted(contract) {
  if (contract.problems.length === 0) return true
  for (const problem of contract.problems) console.error(`FAIL browser-lane contract: ${problem}`)
  process.exitCode = 1
  return false
}

/** Resolve the host and browser, or report the named skip/failure. */
async function laneTools() {
  const dsh = process.env.DSH_BIN || 'dsh'
  const probe = dshProbe(dsh)
  if (probe === null) {
    skipOrFail(`'${dsh}' is not available`)
    return null
  }
  const { chromium, reason } = await loadChromium()
  if (chromium === null) {
    skipOrFail(reason)
    return null
  }
  return { chromium, probe }
}

/** Validate the manifest, then run the full or targeted lane. */
async function runLane(manifest, options) {
  const contract = laneContract(manifest)
  if (!contractAccepted(contract)) return
  coverageAttempt = await startCoverage(root, BROWSER)
  if (!coverageAttempt.scheduled) {
    delete process.env.DSH_GATE_MODE
    delete process.env.DSH_GATE_RUN
    if (!coverageAttempt.nested) delete process.env.DSH_BUILD_GENERATION
  }
  measurementBuild = await consumerBuild(root)
  const tools = await laneTools()
  if (tools === null) return
  const input = { ...tools, manifest, ledger: contract.ledger, options }
  if (coverageAttempt.nested) return withCoverageControl(coverageAttempt, control => runBrowserLane({ ...input, control }))
  await runBrowserLane(input)
}

async function main() {
  const options = parseLaneOptions()
  if (options.help) return printUsage()
  const manifest = readManifest()
  if (options.list) return printScenarioList(manifest)
  await runLane(manifest, options)
}

runCli(import.meta.url, main, 'browser-panel')
