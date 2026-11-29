#!/usr/bin/env node
/**
 * Panel UI capture lane: the replayable before/after screenshot matrix.
 *
 * Starts one throwaway DSH host from the local `lib/` artifact (random loopback
 * port, scripted model, temporary `DSH_HOME`), seeds the primary browser
 * project fixture, then shoots the Cowork panel at four viewports in both
 * themes plus four panel states. Every image is a viewport screenshot at
 * `deviceScaleFactor: 2`, so a before image and its after counterpart are
 * comparable pixel for pixel.
 *
 * The run is split into small steps — arguments, git facts, host boot, page
 * entry, per-state arming, per-shot capture, manifest — so each one reads on its
 * own and the code-health gate keeps it reviewable. The host, dialog, page and
 * CLI plumbing shared with the coverage lane lives in `ui-capture-support.mjs`.
 *
 * `--phase` only names the files and the manifest; the lane never edits source.
 * It fails instead of falling back when the panel or the dark theme is missing,
 * because a wrong image is worse evidence than no image.
 *
 * Usage: `npm run ui:capture -- --phase <before|after> [--out <dir>]`
 */
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startDshHost } from './dsh-host-session.mjs'
import { sanitizeEvidenceText } from './evidence-sanitize.mjs'
import {
  dismissFirstRun,
  handleStartDialog,
  openCoworkPanel,
  openHostPage,
  runCli,
  watchPage,
  writePageDiagnostics,
} from './ui-capture-support.mjs'
import { startScriptedModel, text } from '../../tests/e2e/support/scripted-model.mjs'
import { BROWSER_TOPICS, seedBrowserProject } from '../../tests/browser/fixtures.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const DEFAULT_OUT = 'docs/design/ui-replication/assets/m5'

const PHASES = Object.freeze(['before', 'after'])
const THEMES = Object.freeze(['light', 'dark'])
const LOCALE = 'zh-CN'
const TIMEZONE = 'Asia/Shanghai'
const DEVICE_SCALE_FACTOR = 2
const REDUCED_MOTION = 'reduce'
const PANEL_TIMEOUT_MS = 30_000
const MAX_PORCELAIN_LINES = 200
const MAX_CONSOLE_LINES = 200
const MENU_OPEN_TAB_LIMIT = 8

/** The four viewports of the §3 matrix; the logical size is the viewport itself. */
const VIEWPORTS = Object.freeze([
  Object.freeze({ name: '1280', width: 1280, height: 900 }),
  Object.freeze({ name: '1024', width: 1024, height: 900 }),
  Object.freeze({ name: '768', width: 768, height: 900 }),
  Object.freeze({ name: '390', width: 390, height: 844 }),
])

/**
 * One fixed work root for the host repository and the seeded project.
 *
 * The path is stable on purpose: it is painted into the panel header and the
 * sidebar, so a random temp name would put a different string in every capture
 * and make the before/after pixel diff report a difference that is not the UI.
 */
const WORK_ROOT = join(tmpdir(), 'cowork-ui-capture-work')
const WORK_REPO = join(WORK_ROOT, 'primary-repo')

/** The scripted provider model ids the host patch exposes. */
const SCRIPTED_MODELS = Object.freeze([
  '    models:',
  '      - id: deepseek-flash',
  '        name: scripted-ui-capture-flash',
  '        contextWindow: 200000',
  '      - id: deepseek-pro',
  '        name: scripted-ui-capture-pro',
  '        contextWindow: 200000',
])

/** The panel state the fourth state shot exercises; the rest are `default`. */
const STATE_SHOTS = Object.freeze([
  Object.freeze({ name: 'menu-open', label: 'card ⋯ menu open, first item focused' }),
  Object.freeze({ name: 'filter-active', label: 'card filter toggled on (data-active=true)' }),
  Object.freeze({ name: 'resolved-expanded', label: 'resolved group expanded, its card visible' }),
  Object.freeze({ name: 'tab-focus', label: 'keyboard Tab lands on a panel tab' }),
])

/** The 12 shots in capture order: light viewports, light states, then dark. */
function shotList() {
  const shots = []
  for (const viewport of VIEWPORTS) {
    shots.push({ viewport: viewport.name, width: viewport.width, height: viewport.height, theme: 'light', state: 'default' })
  }
  for (const state of STATE_SHOTS) {
    shots.push({ viewport: '1280', width: 1280, height: 900, theme: 'light', state: state.name, label: state.label })
  }
  for (const viewport of VIEWPORTS) {
    shots.push({ viewport: viewport.name, width: viewport.width, height: viewport.height, theme: 'dark', state: 'default' })
  }
  return shots
}

/** Filename of one shot: the phase suffix is the only thing `--phase` changes. */
function fileName(shot, phase) {
  const state = shot.state === 'default' ? '' : `-${shot.state}`
  return `panel-${shot.viewport}-${shot.theme}${state}-${phase}.png`
}

function shotsFor(theme) {
  return shotList().filter((entry) => entry.theme === theme)
}

// ---------------------------------------------------------------- arguments

/** Split `--flag=value` into its flag and inline value. */
function splitFlag(arg) {
  const equals = arg.indexOf('=')
  if (equals === -1) return { flag: arg, inline: null }
  return { flag: arg.slice(0, equals), inline: arg.slice(equals + 1) }
}

/** The value of one option: inline for `--k=v`, otherwise the next argument. */
function optionValue(argv, index, inline) {
  if (inline !== null) return inline
  return argv[index + 1] ?? null
}

const OPTION_READERS = Object.freeze({
  '--phase': (options, value) => { options.phase = value },
  '--out': (options, value) => { options.out = value },
})

function readOption(options, flag, value, rawArg) {
  const reader = OPTION_READERS[flag]
  if (reader === undefined) throw new Error(`unknown argument: ${rawArg}`)
  reader(options, value)
}

function assertPhase(phase) {
  if (!PHASES.includes(phase)) throw new Error(`--phase must be one of ${PHASES.join('|')} (got ${String(phase)})`)
}

function assertOut(out) {
  if (typeof out !== 'string' || out.trim() === '') throw new Error('--out needs a directory')
}

function finishOptions(options) {
  if (options.help === true) return options
  assertPhase(options.phase)
  assertOut(options.out)
  return options
}

/** Parse `--phase <value>` / `--out <value>` (also `--key=value`). */
function parseArgs(argv) {
  const options = { phase: null, out: DEFAULT_OUT }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const { flag, inline } = splitFlag(arg)
    if (flag === '--help') {
      options.help = true
      continue
    }
    readOption(options, flag, optionValue(argv, index, inline), arg)
    if (inline === null) index += 1
  }
  return finishOptions(options)
}

// -------------------------------------------------------------- environment

/** Run one git command and return its non-empty output lines. */
function gitLines(args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} exited ${String(result.status)}`)
  return result.stdout.split('\n').filter((line) => line !== '')
}

/** The working-tree identity a reviewer needs to judge a before image. */
function gitFacts() {
  return {
    head: spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim(),
    porcelain: gitLines(['status', '--porcelain']).slice(0, MAX_PORCELAIN_LINES),
    srcClientDirty: gitLines(['status', '--porcelain', '--', 'src/client']),
  }
}

/**
 * A `before` image is evidence only while the UI it photographs is untouched.
 * An `after` image is the opposite by definition: it is shot on the migrated
 * tree, so its `srcClientDirty` lines are recorded in the manifest instead of
 * blocking the run.
 */
function assertBeforeTreeIsClean(phase, facts) {
  if (phase !== 'before') return
  if (facts.srcClientDirty.length === 0) return
  throw new Error(`src/client is dirty; a before image must come from a tree whose UI is unchanged:\n${facts.srcClientDirty.join('\n')}`)
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

/** Read a PNG's pixel size from its IHDR, without adding an image dependency. */
function pngPixelSize(filePath) {
  const head = readFileSync(filePath).subarray(0, 24)
  const signature = head.subarray(0, 8).toString('hex')
  if (signature !== '89504e470d0a1a0a') throw new Error(`${filePath} is not a PNG`)
  return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) }
}

function playwrightVersion() {
  try {
    return JSON.parse(readFileSync(resolve(root, 'node_modules/playwright/package.json'), 'utf8')).version
  } catch {
    return 'unknown'
  }
}

function dshVersion(dsh) {
  const probe = spawnSync(dsh, ['--version'], { encoding: 'utf8', timeout: 15_000 })
  if (probe.error !== undefined || probe.status !== 0) {
    throw new Error(`'${dsh} --version' failed; install dsh or set DSH_BIN to capture from a real host`)
  }
  return probe.stdout.trim()
}

/** Resolve one path for the manifest: repo-relative inside the tree, else absolute. */
function manifestPath(filePath) {
  const rel = relative(root, filePath).split(sep).join('/')
  return rel.startsWith('../') ? filePath : rel
}

async function loadChromium() {
  let playwright
  try {
    playwright = await import('playwright')
  } catch {
    throw new Error('playwright is not installed; run npm ci && npx playwright install chromium')
  }
  const executable = playwright.chromium.executablePath()
  if (!existsSync(executable)) throw new Error(`Chromium is not installed at ${executable}; run npx playwright install chromium`)
  return playwright.chromium
}

function prepareWorkRoot() {
  rmSync(WORK_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  mkdirSync(WORK_REPO, { recursive: true })
}

function cleanupWorkRoot() {
  rmSync(WORK_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

// ------------------------------------------------------------------- page

/** Two frames of rAF: the panel has painted and its transitions have started. */
async function settleFrame(page) {
  await page.evaluate(() => new Promise((resolveFrame) => {
    requestAnimationFrame(() => { requestAnimationFrame(() => { resolveFrame(null) }) })
  }))
}

/** Wait until the first overview read painted groups or an empty/error surface. */
async function waitForOverview(page) {
  await page.locator('.cw-group, .cw-notice').first().waitFor({ timeout: PANEL_TIMEOUT_MS })
}

function card(page, topicId) {
  return page.locator(`.cw-card[data-topic-id="${topicId}"]`)
}

function runningCard(page) {
  return card(page, BROWSER_TOPICS.running)
}

/** Bound the console sink the failure evidence keeps. */
function recordConsole(consoleLines, line) {
  if (consoleLines.length >= MAX_CONSOLE_LINES) return
  consoleLines.push(line)
}

/** Load one page into the panel; bound console output for failure evidence. */
async function openCapturePage({ context, host, consoleLines }) {
  const page = await context.newPage()
  await handleStartDialog(page)
  watchPage(page, {
    onPageError: (message) => { recordConsole(consoleLines, `pageerror: ${message}`) },
    onConsole: (type, text) => { recordConsole(consoleLines, `${type}: ${text}`) },
  })
  await openHostPage(page, host, PANEL_TIMEOUT_MS)
  await waitForOverview(page)
  await runningCard(page).waitFor({ timeout: PANEL_TIMEOUT_MS })
  return page
}

/** The dark theme is the host's, not the plugin's; a light page must never pass. */
async function assertDarkTheme(page) {
  const isDark = () => page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))
  if (await isDark()) return
  // A host that reads the preference at boot needs the reload; emulateMedia keeps
  // the flag on the same context instead of faking the attribute ourselves.
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('[data-composer-input][contenteditable="true"]').first().waitFor({ timeout: PANEL_TIMEOUT_MS })
  await dismissFirstRun(page)
  await openCoworkPanel(page, PANEL_TIMEOUT_MS)
  await waitForOverview(page)
  await runningCard(page).waitFor({ timeout: PANEL_TIMEOUT_MS })
  if (!(await isDark())) throw new Error('dark theme requested but document.body has no data-ds-dark-theme; refusing to shoot a light page')
}

/** Every image needs the real panel: visible, painted, and non-zero wide. */
async function assertPanel(page, shot) {
  const name = `${shot.viewport}-${shot.theme}-${shot.state}`
  const panel = page.getByTestId('cw-panel')
  if (!(await panel.isVisible().catch(() => false))) throw new Error(`[data-testid=cw-panel] is not visible for ${name}`)
  const box = await panel.boundingBox()
  if (box === null || box.width <= 0) throw new Error(`[data-testid=cw-panel] has no width for ${name}`)
}

// ------------------------------------------------------------------ states

function runningFilter(page) {
  return runningCard(page).getByTestId('cw-topic-filter')
}

function resolvedGroup(page) {
  return page.locator('.cw-group[data-group="resolved"]')
}

async function applyMenuOpen(page) {
  const target = runningCard(page)
  await target.locator('.cw-card-more').click()
  await target.locator('.cw-card-menu').waitFor({ timeout: 10_000 })
  const focusedRole = await page.evaluate(() => document.activeElement?.getAttribute('role') ?? '')
  if (focusedRole !== 'menuitem') throw new Error(`menu-open: first menu item is not focused (activeElement role: ${focusedRole})`)
}

async function applyFilterActive(page) {
  const filter = runningFilter(page)
  await filter.click()
  if (await filter.getAttribute('data-active') !== 'true') throw new Error('filter-active: the filter button did not become data-active=true')
}

async function applyResolvedExpanded(page) {
  const group = resolvedGroup(page)
  await group.locator('.cw-group-toggle').click()
  const resolvedCard = group.locator('.cw-card').first()
  await resolvedCard.waitFor({ timeout: 10_000 })
  if (!(await resolvedCard.isVisible())) throw new Error('resolved-expanded: the resolved card is not visible')
}

function panelTabFocused(page) {
  return page.evaluate(() => document.activeElement?.classList?.contains('cw-tab') === true)
}

async function assertPanelTabSelected(page) {
  const selected = await page.evaluate(() => document.activeElement?.getAttribute('aria-selected') ?? '')
  if (selected === '') throw new Error('tab-focus: focused element is a .cw-tab without aria-selected')
}

/** One real Tab keypress per attempt until a panel tab owns the focus. */
async function tabToPanelTab(page) {
  for (let press = 0; press < MENU_OPEN_TAB_LIMIT; press += 1) {
    await page.keyboard.press('Tab')
    if (await panelTabFocused(page)) {
      await assertPanelTabSelected(page)
      return
    }
  }
  throw new Error(`tab-focus: ${MENU_OPEN_TAB_LIMIT} Tab presses did not reach a .cw-tab`)
}

async function applyTabFocus(page) {
  // The refresh button sits immediately before the tab strip, so Tab is a real
  // keypress with a deterministic origin inside the panel.
  await page.locator('.cw-icon-button').click()
  await waitForOverview(page)
  await tabToPanelTab(page)
}

async function resetMenuOpen(page) {
  await page.keyboard.press('Escape')
  await page.locator('.cw-card-menu').waitFor({ state: 'detached', timeout: 10_000 })
}

async function resetFilterActive(page) {
  const filter = runningFilter(page)
  await filter.click()
  if (await filter.getAttribute('data-active') !== 'false') throw new Error('filter-active reset: the filter stayed on')
}

async function resetResolvedExpanded(page) {
  await resolvedGroup(page).locator('.cw-group-toggle').click()
}

const STATE_APPLY = Object.freeze({
  'menu-open': applyMenuOpen,
  'filter-active': applyFilterActive,
  'resolved-expanded': applyResolvedExpanded,
  'tab-focus': applyTabFocus,
})

const STATE_RESET = Object.freeze({
  'menu-open': resetMenuOpen,
  'filter-active': resetFilterActive,
  'resolved-expanded': resetResolvedExpanded,
})

/** Put the panel into the shot's state and prove it before the shutter. */
async function applyState(page, state) {
  if (state === 'default') return
  const apply = STATE_APPLY[state]
  if (apply === undefined) throw new Error(`unknown state: ${state}`)
  await apply(page)
}

/** Leave the panel as the next shot expects it. */
async function resetState(page, state) {
  const reset = STATE_RESET[state]
  if (reset === undefined) return
  await reset(page)
}

// ----------------------------------------------------------------- capture

function contextOptions(theme) {
  return {
    locale: LOCALE,
    timezoneId: TIMEZONE,
    viewport: { width: VIEWPORTS[0].width, height: VIEWPORTS[0].height },
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
    reducedMotion: REDUCED_MOTION,
    colorScheme: theme,
  }
}

/** The manifest entry of one written image. */
function imageRecord(file, shot) {
  return {
    file: manifestPath(file),
    viewport: { width: shot.width, height: shot.height },
    theme: shot.theme,
    state: shot.state,
    sha256: sha256File(file),
    logicalSize: { width: shot.width, height: shot.height },
    pixelSize: pngPixelSize(file),
  }
}

/** Set the viewport, arm the state, prove the panel, shoot, then reset. */
async function captureShot({ page, shot, phase, outDir }) {
  await page.setViewportSize({ width: shot.width, height: shot.height })
  await applyState(page, shot.state)
  await settleFrame(page)
  await assertPanel(page, shot)
  const file = join(outDir, fileName(shot, phase))
  await page.screenshot({ path: file, animations: 'disabled' })
  await resetState(page, shot.state)
  return imageRecord(file, shot)
}

async function captureShots({ page, theme, phase, outDir }) {
  const images = []
  for (const shot of shotsFor(theme)) {
    images.push(await captureShot({ page, shot, phase, outDir }))
  }
  return images
}

/** Shoot one theme's column of the matrix and return its manifest entries. */
async function captureTheme({ chromium, host, theme, phase, outDir, state }) {
  const context = await chromium.newContext(contextOptions(theme))
  try {
    const page = await openCapturePage({ context, host, consoleLines: state.consoleLines })
    state.page = page
    if (theme === 'dark') await assertDarkTheme(page)
    return await captureShots({ page, theme, phase, outDir })
  } finally {
    await context.close().catch(() => {})
  }
}

async function captureThemes({ chromium, host, phase, outDir, state }) {
  const images = []
  for (const theme of THEMES) {
    images.push(...await captureTheme({ chromium, host, theme, phase, outDir, state }))
  }
  return images
}

// ---------------------------------------------------------------- problems

/** A pixel size must be exactly the logical size at the device pixel ratio. */
function sizeProblems(image) {
  const expectedWidth = image.logicalSize.width * DEVICE_SCALE_FACTOR
  const expectedHeight = image.logicalSize.height * DEVICE_SCALE_FACTOR
  if (image.pixelSize.width === expectedWidth && image.pixelSize.height === expectedHeight) return []
  return [`${image.file}: pixel ${image.pixelSize.width}x${image.pixelSize.height} is not ${DEVICE_SCALE_FACTOR}x the logical size`]
}

/** Two shots must never carry the same pixels (a repeated frame is not evidence). */
function repeatedPixelProblems(images) {
  const seen = new Map()
  const problems = []
  for (const image of images) {
    const first = seen.get(image.sha256)
    if (first === undefined) {
      seen.set(image.sha256, image.file)
      continue
    }
    problems.push(`${image.file} repeats the pixels of ${first}`)
  }
  return problems
}

function imageProblems(images) {
  return [...images.flatMap(sizeProblems), ...repeatedPixelProblems(images)]
}

// ---------------------------------------------------------------- manifest

function commandLine(phase, outArg) {
  return `node scripts/evidence/ui-capture.mjs --phase ${phase} --out ${outArg}`
}

function buildManifest({ run, host, images, phase, outArg }) {
  return {
    formatVersion: 1,
    phase,
    command: commandLine(phase, outArg),
    generatedAt: new Date().toISOString(),
    head: run.facts.head,
    porcelain: run.facts.porcelain,
    srcClientDirty: run.facts.srcClientDirty,
    pluginVersion: host.packageJson.version,
    dshVersion: run.version,
    nodeVersion: process.version,
    playwrightVersion: playwrightVersion(),
    locale: LOCALE,
    timezone: TIMEZONE,
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
    reducedMotion: REDUCED_MOTION,
    images,
  }
}

function writeManifest(outDir, phase, manifest) {
  writeFileSync(join(outDir, `manifest-${phase}.json`), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
}

/** Check the shot contract, write the manifest and return it. */
function finishCapture({ run, host, images, phase, outArg, outDir }) {
  const problems = imageProblems(images)
  if (problems.length > 0) throw new Error(problems.join('; '))
  const manifest = buildManifest({ run, host, images, phase, outArg })
  writeManifest(outDir, phase, manifest)
  return manifest
}

// -------------------------------------------------------------------- run

/** Everything a lane run needs before the host starts; fails fast on a dirty tree. */
async function prepareRun({ phase, outArg, outDir }) {
  const facts = gitFacts()
  assertBeforeTreeIsClean(phase, facts)
  const dsh = process.env.DSH_BIN ?? 'dsh'
  const version = dshVersion(dsh)
  const chromium = await loadChromium()
  mkdirSync(outDir, { recursive: true })
  prepareWorkRoot()
  return { facts, version, chromium, outDir, outArg }
}

/** The scripted model plus the host that points its provider at that model. */
async function startScriptedHost() {
  const model = await startScriptedModel()
  model.setHandler(({ prompt }) => text(`收到：${prompt}`))
  const host = await startDshHost({
    patchRepoPath: WORK_REPO,
    cwd: WORK_REPO,
    profileName: 'cowork-ui-capture',
    prefix: 'cowork-ui-capture-host-',
    env: { DEEPSEEK_API_KEY: 'ui-capture-scripted-key' },
    patchOptions: {
      extraEntries: [
        '- id: llm-deepseek',
        '  config:',
        `    baseURL: ${model.origin}`,
        ...SCRIPTED_MODELS,
        '- id: session-title-llm',
        '  disabled: true',
      ],
    },
  })
  return { model, host }
}

/** The host Remote API envelope: `{ args: { request } }`, answered with a result. */
async function hostRpc(host, method, request) {
  const response = await fetch(`${host.origin}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: host.cookie },
    body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args: { request } } }),
  })
  return unwrapHostResult(method, await response.json())
}

function hostFailureMessage(method, result, body) {
  return `${method}: ${JSON.stringify(result?.error ?? body)}`
}

function unwrapHostResult(method, body) {
  const result = body?.result
  if (result?.ok === true) return result.value
  throw new Error(hostFailureMessage(method, result, body))
}

/** One workspace, one session, then the primary project fixture. */
async function seedPrimaryProject(host) {
  const workspace = await hostRpc(host, 'workspace/create', { path: WORK_REPO })
  const session = await hostRpc(host, 'session/create', { workspaceId: workspace.workspace.workspaceId })
  return seedBrowserProject(WORK_REPO, session.sessionId)
}

/** Bounded diagnostics in /tmp: never `.dsh-cowork`, never the shipped tree. */
async function writeFailureEvidence({ page, error, consoleLines }) {
  const target = join(tmpdir(), `cowork-ui-capture-${randomUUID()}`)
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'error.txt'), sanitizeEvidenceText(String(error?.stack ?? error)), 'utf8')
  writeFileSync(join(target, 'console.txt'), sanitizeEvidenceText(consoleLines.join('\n')), 'utf8')
  if (page !== undefined) await writePageDiagnostics(page, target)
  return target
}

async function reportFailure(state, error) {
  const target = await writeFailureEvidence({ page: state.page, error, consoleLines: state.consoleLines })
  console.error(`  evidence: ${target}`)
}

async function closeLane({ browser, host, model }) {
  await browser?.close().catch(() => {})
  await host?.stop()
  await model?.close()
}

async function capture({ phase, outArg, outDir }) {
  const run = await prepareRun({ phase, outArg, outDir })
  const state = { page: undefined, consoleLines: [] }
  let model
  let host
  let browser
  try {
    const started = await startScriptedHost()
    model = started.model
    host = started.host
    await seedPrimaryProject(host)
    browser = await run.chromium.launch({ headless: true })
    const images = await captureThemes({ chromium: browser, host, phase, outDir, state })
    return finishCapture({ run, host, images, phase, outArg, outDir })
  } catch (error) {
    await reportFailure(state, error)
    throw error
  } finally {
    await closeLane({ browser, host, model })
  }
}

function printRun(manifest, outDir) {
  console.log(`PASS ui-capture: ${manifest.images.length} images, phase ${manifest.phase}`)
  for (const image of manifest.images) {
    console.log(`  ${image.file} · ${image.logicalSize.width}x${image.logicalSize.height}@${DEVICE_SCALE_FACTOR} · ${image.sha256.slice(0, 12)}`)
  }
  console.log(`  manifest: ${manifestPath(join(outDir, `manifest-${manifest.phase}.json`))}`)
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help === true) {
    console.log('usage: node scripts/evidence/ui-capture.mjs --phase <before|after> [--out <dir>]')
    return
  }
  const outDir = resolve(root, options.out)
  // The manifest records the argument a reviewer can paste again.
  const outArg = manifestPath(outDir)
  try {
    const manifest = await capture({ phase: options.phase, outArg, outDir })
    printRun(manifest, outDir)
  } finally {
    cleanupWorkRoot()
  }
}

runCli(import.meta.url, main, 'ui-capture')
