#!/usr/bin/env node
/**
 * UI capture lane: the replayable before/after screenshot matrix.
 *
 * Starts one throwaway DSH host from the local `lib/` artifact (random loopback
 * port, scripted model, temporary `DSH_HOME`), seeds the primary browser
 * project fixture, then shoots the requested surfaces — the Cowork panel, its
 * request inbox, the work-item viewer and the project-memory placeholder — at
 * four viewports in both themes plus their named states. Every image is a
 * viewport screenshot at `deviceScaleFactor: 2`, so a before image and its
 * after counterpart are comparable pixel for pixel.
 *
 * The panel is the default surface, so the historical M5 command keeps producing
 * the same twelve images. `--interface all` also captures the other three
 * surfaces when a comprehensive review needs them.
 *
 * The run is split into small steps — arguments, git facts, host boot, page
 * entry, per-surface entry, per-state arming, per-shot capture, manifest — so
 * each one reads on its own and the code-health gate keeps it reviewable. The
 * host, dialog, page and CLI plumbing shared with the coverage lane lives in
 * `ui-capture-support.mjs`.
 *
 * `--phase` only names the files and the manifest; the lane never edits source.
 * It fails instead of falling back when the surface or the dark theme is
 * missing, because a wrong image is worse evidence than no image.
 *
 * Usage: `npm run evidence:ui-capture -- --phase <before|after> [--interface <name,all>] [--out <dir>]`
 */
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installSignalCleanup, startDshHost } from '../lib/dsh-host-session.mjs'
import { sanitizeEvidenceText } from '../lib/evidence-sanitize.mjs'
import {
  dismissFirstRun,
  handleStartDialog,
  openCoworkPanel,
  openHostPage,
  runCli,
  watchPage,
  writePageDiagnostics,
} from '../lib/ui-capture-support.mjs'
import { startScriptedModel, text } from '../lib/scripted-model.mjs'
import { BROWSER_ARTIFACT, BROWSER_TOPICS, seedBrowserProject } from '../../tests/browser/fixtures.mjs'
import { engageSession } from '../../tests/browser/scenarios.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const DEFAULT_OUT = '.dsh-cowork/ui-review'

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
/** The one conversation the viewer surface needs; its reply stays short so the
 * memory screenshot never publishes a rendered agent prompt. */
const VIEWER_SESSION_MESSAGE = '截图会话：打开工作项'
const VIEWER_SESSION_REPLY = '截图会话已就绪。'

/**
 * The host session the fixture is seeded into. A reloaded page can land on a
 * blank draft session; typing there would create a second session, and the
 * artifact (owned by this one) would open in the cross-session read-only state.
 */
let PRIMARY_SESSION_ID = ''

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

/** The surfaces this lane can photograph; `panel` is the M5 default. */
const SURFACES = Object.freeze(['panel', 'inbox', 'viewer', 'memory'])
const DEFAULT_SURFACE = 'panel'

/**
 * Named states per surface, shot at 1280 wide after that surface's light
 * viewports. A state's `theme` defaults to light; the viewer menu is captured in
 * both themes because its surface elevation is a B5 token decision.
 */
const SURFACE_STATES = Object.freeze({
  panel: Object.freeze([
    Object.freeze({ name: 'menu-open', label: 'card ⋯ menu open, first item focused' }),
    Object.freeze({ name: 'filter-active', label: 'card filter toggled on (data-active=true)' }),
    Object.freeze({ name: 'resolved-expanded', label: 'resolved group expanded, its card visible' }),
    Object.freeze({ name: 'tab-focus', label: 'keyboard Tab lands on a panel tab' }),
  ]),
  inbox: Object.freeze([
    Object.freeze({ name: 'note', label: 'first proposal notification scrolled into view' }),
  ]),
  viewer: Object.freeze([
    Object.freeze({ name: 'menu-open', theme: 'light', label: 'viewer ⋯ menu open' }),
    Object.freeze({ name: 'menu-open', theme: 'dark', label: 'viewer ⋯ menu open in the dark theme' }),
  ]),
  memory: Object.freeze([]),
})

/**
 * One surface's §3 matrix: the four light viewports, the same four in the dark
 * theme, then its named states. States sit last on purpose: closing one
 * restores focus to its trigger, and a focus ring left behind must not leak into
 * the default cells a later shot photographs.
 */
/** The four default viewports of one theme. */
function viewportShots(surface, theme) {
  return VIEWPORTS.map((viewport) => ({
    surface,
    viewport: viewport.name,
    width: viewport.width,
    height: viewport.height,
    theme,
    state: 'default',
  }))
}

/** One named state at the 1280 board. */
function stateShot(surface, state) {
  return {
    surface,
    viewport: '1280',
    width: 1280,
    height: 900,
    theme: state.theme ?? 'light',
    state: state.name,
    label: state.label,
  }
}

function matrixShots(surface) {
  return [
    ...viewportShots(surface, 'light'),
    ...viewportShots(surface, 'dark'),
    ...SURFACE_STATES[surface].map((state) => stateShot(surface, state)),
  ]
}

/** The shots in capture order for the requested surfaces. */
function shotList(interfaces) {
  return interfaces.flatMap((surface) => matrixShots(surface))
}

/** Filename of one shot: surface, viewport, theme, state and the phase suffix. */
function fileName(shot, phase) {
  const state = shot.state === 'default' ? '' : `-${shot.state}`
  return `${shot.surface}-${shot.viewport}-${shot.theme}${state}-${phase}.png`
}

function shotsFor(theme, interfaces) {
  return shotList(interfaces).filter((entry) => entry.theme === theme)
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
  '--interface': (options, value) => { options.interfaces = value },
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

/**
 * `--interface` accepts one surface, a comma list, or `all`. The parsed order is
 * the capture order; duplicates collapse so one surface is never shot twice.
 */
function resolveInterfaces(value) {
  const requested = value.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '')
  const names = requested.includes('all') ? [...SURFACES] : requested
  const unknown = names.find((name) => !SURFACES.includes(name))
  if (unknown !== undefined) throw new Error(`--interface must name ${SURFACES.join('|')} or all (got ${unknown})`)
  if (names.length === 0) throw new Error('--interface needs at least one surface')
  return [...new Set(names)]
}

function finishOptions(options) {
  if (options.help === true) return options
  assertPhase(options.phase)
  assertOut(options.out)
  options.interfaces = resolveInterfaces(options.interfaces)
  return options
}

/** Parse `--phase`, `--interface` and `--out` (also `--key=value`). */
function parseArgs(argv) {
  const options = { phase: null, interfaces: DEFAULT_SURFACE, out: DEFAULT_OUT }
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

/**
 * Read the installed Playwright version or throw with the unreadable path.
 *
 * @param {string} [rootDir] Repository root that owns node_modules.
 * @returns {string} Version string.
 */
function readPackageVersion(file) {
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  const version = typeof parsed.version === 'string' ? parsed.version.trim() : ''
  if (version === '') throw new Error(`${file} is unreadable: version is missing`)
  return version
}

export function readPlaywrightVersion(rootDir = root) {
  return readPackageVersion(resolve(rootDir, 'node_modules/playwright/package.json'))
}

function playwrightVersion() {
  try {
    return readPlaywrightVersion()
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

/** A named surface's root must be visible and painted before the shutter. */
async function assertVisibleBox(page, testId, name, label) {
  const locator = page.getByTestId(testId)
  if (!(await locator.isVisible().catch(() => false))) throw new Error(`[data-testid=${testId}] is not visible for ${name}`)
  const box = await locator.boundingBox()
  if (box === null || box.width <= 0) throw new Error(`[data-testid=${testId}] has no width for ${name} (${label})`)
}

/** Shorthands for the per-surface assertions below. */
async function assertPanelSurface(page, name) {
  return assertVisibleBox(page, 'cw-panel', name, 'panel')
}

/** The memory tab is a placeholder; its body must still paint inside the panel. */
async function assertMemorySurface(page, name) {
  const placeholder = page.getByTestId('cw-tab-placeholder')
  if (!(await placeholder.isVisible().catch(() => false))) throw new Error(`[data-testid=cw-tab-placeholder] is not visible for ${name}`)
  return assertVisibleBox(page, 'cw-panel', name, 'memory tab body')
}

/** The inbox is a narrow focus pane or, on a wide sidebar, its own column. */
async function assertInboxSurface(page, name) {
  const focus = page.getByTestId('cw-inbox-focus')
  const label = await focus.isVisible().catch(() => false) ? 'narrow inbox focus pane' : 'wide inbox column'
  return assertVisibleBox(page, 'cw-inbox', name, label)
}

/**
 * What the viewport actually shows at the viewer's centre. `isVisible` still
 * passes behind the host's narrow overlay, so this is the occlusion proof.
 */
function viewerFrame(page) {
  return page.evaluate(() => {
    const viewer = document.querySelector('[data-testid="cwi-viewer"]')
    if (viewer === null) return null
    const rect = viewer.getBoundingClientRect()
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
    return { width: rect.width, covered: hit === null || !(viewer === hit || viewer.contains(hit)) }
  })
}

async function assertViewerTitle(page, name) {
  if (!(await page.getByTestId('cwi-title').isVisible().catch(() => false))) {
    throw new Error(`[data-testid=cwi-title] is not visible for ${name}`)
  }
}

async function assertViewerFrame(page, name) {
  const frame = await viewerFrame(page)
  if (frame === null) throw new Error(`[data-testid=cwi-viewer] is missing for ${name}`)
  if (frame.covered) throw new Error(`[data-testid=cwi-viewer] is occluded for ${name}`)
  if (frame.width < 300) throw new Error(`[data-testid=cwi-viewer] is narrower than 300px for ${name}`)
}

async function assertViewerSurface(page, name) {
  await assertVisibleBox(page, 'cwi-viewer', name, 'work-item viewer')
  await assertViewerTitle(page, name)
  await assertViewerFrame(page, name)
}

/**
 * At 390px the host right sidebar overlays the conversation, so the viewer sits
 * behind it. Collapse the sidebar for those shots and restore it afterwards;
 * the @media geometry rule itself is covered by the browser lane.
 */
async function collapseRightSidebar(page) {
  const toggle = page.locator('button[data-sidebar-right-toggle]')
  if (await toggle.count() === 0) throw new Error('viewer 390: the host right sidebar has no collapse control')
  await toggle.click()
  await page.locator('button[data-sidebar-right-expand]').waitFor({ timeout: PANEL_TIMEOUT_MS })
}

async function expandRightSidebar(page) {
  const expand = page.locator('button[data-sidebar-right-expand]')
  if (await expand.count() === 0) return
  await expand.click()
  await page.getByTestId('cw-panel').waitFor({ timeout: PANEL_TIMEOUT_MS })
}

const SURFACE_ASSERT = Object.freeze({
  panel: assertPanelSurface,
  memory: assertMemorySurface,
  inbox: assertInboxSurface,
  viewer: assertViewerSurface,
})

/** Every image needs the real surface it claims: visible, painted, non-zero wide. */
async function assertSurface(page, shot) {
  const name = `${shot.surface}-${shot.viewport}-${shot.theme}-${shot.state}`
  const assert = SURFACE_ASSERT[shot.surface]
  if (assert === undefined) throw new Error(`unknown surface: ${shot.surface}`)
  await assert(page, name)
}

// --------------------------------------------------------------- surfaces

/** The panel list is already on screen when the page opens. */
async function preparePanel(page) {
  await waitForOverview(page)
  await runningCard(page).waitFor({ timeout: PANEL_TIMEOUT_MS })
}

/**
 * Enter the request inbox. Every §3 viewport leaves the host sidebar in narrow
 * mode, where the inbox is one click behind the "需要你处理" banner; a wide
 * sidebar already shows the inbox column.
 */
async function prepareInbox(page) {
  if (await page.getByTestId('cw-inbox-focus').isVisible().catch(() => false)) return
  const banner = page.getByTestId('cw-needs-you-banner')
  if (await banner.isVisible().catch(() => false)) await banner.click()
  await page.getByTestId('cw-inbox-focus').waitFor({ timeout: PANEL_TIMEOUT_MS })
  await page.getByTestId('cw-inbox-item').first().waitFor({ timeout: PANEL_TIMEOUT_MS })
}

/**
 * Select the seeded session; after a reload the host can be showing a blank
 * draft instead, and a prompt typed there would start a second session whose
 * viewer is cross-session read-only.
 */
async function selectPrimarySession(page) {
  const row = page.locator(`[data-row-key="session:${PRIMARY_SESSION_ID}"]`)
  if (await row.count() === 0) return
  await row.click()
  await page.locator('[data-composer-input][contenteditable="true"]').first().waitFor({ timeout: PANEL_TIMEOUT_MS })
}

/** Start one conversation, open the work-item list and the seeded artifact. */
async function prepareViewer(page) {
  if (await page.getByTestId('cwi-title').isVisible().catch(() => false)) return
  if (await page.getByTestId('cw-inbox-focus').isVisible().catch(() => false)) {
    await page.getByTestId('cw-inbox-back').click()
    await page.getByTestId('cw-needs-you-banner').waitFor({ timeout: PANEL_TIMEOUT_MS })
  }
  await selectPrimarySession(page)
  // The seeded session keeps its conversation across themes; engaging twice
  // would add a duplicate turn to the memory screenshot.
  if ((await page.getByText(VIEWER_SESSION_REPLY, { exact: false }).count()) === 0) {
    await engageSession(page, VIEWER_SESSION_MESSAGE, VIEWER_SESSION_REPLY)
  }
  // Selecting a session can move the host sidebar off the Cowork pane.
  await openCoworkPanel(page, PANEL_TIMEOUT_MS)
  await page.locator('[data-testid="cw-tab"][data-tab="work-items"]').click()
  await page.getByTestId('cwi-list').waitFor({ timeout: PANEL_TIMEOUT_MS })
  const artifact = page.locator(`[data-testid="cwi-card"][data-artifact-id="${BROWSER_ARTIFACT}"]`)
  await artifact.waitFor({ timeout: PANEL_TIMEOUT_MS })
  await artifact.click()
  await page.getByTestId('cwi-title').waitFor({ timeout: PANEL_TIMEOUT_MS })
}

/** Close a viewer if one is open, then show the project-memory placeholder tab. */
async function prepareMemory(page) {
  if (await page.getByTestId('cwi-title').isVisible().catch(() => false)) {
    await page.getByTestId('cwi-back').click()
    await page.getByTestId('cwi-title').waitFor({ state: 'detached', timeout: PANEL_TIMEOUT_MS })
  }
  await page.locator('[data-testid="cw-tab"][data-tab="memory"]').click()
  await page.getByTestId('cw-tab-placeholder').waitFor({ timeout: PANEL_TIMEOUT_MS })
}

const SURFACE_PREPARE = Object.freeze({
  panel: preparePanel,
  inbox: prepareInbox,
  viewer: prepareViewer,
  memory: prepareMemory,
})

async function prepareSurface(page, surface) {
  const prepare = SURFACE_PREPARE[surface]
  if (prepare === undefined) throw new Error(`unknown surface: ${surface}`)
  await prepare(page)
}

// ------------------------------------------------------------------ states

function runningFilter(page) {
  return runningCard(page).getByTestId('cw-topic-filter')
}

function resolvedGroup(page) {
  return page.locator('.cw-group[data-group="resolved"]')
}

async function applyPanelMenuOpen(page) {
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

async function resetPanelMenuOpen(page) {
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

async function applyInboxNote(page) {
  // A viewport change can remount the host panel one frame later; the note can
  // disappear between the wait and the scroll. Re-enter the inbox and retry.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await prepareInbox(page)
    const note = page.getByTestId('cw-inbox-note').first()
    await note.waitFor({ timeout: PANEL_TIMEOUT_MS })
    // The note is the scrolling list's target; scroll by element identity
    // instead of Playwright's stability wait, which the rerender can outlive.
    await note.evaluate((element) => { element.scrollIntoView({ block: 'center' }) }).catch(() => {})
    await settleFrame(page)
    const box = await note.boundingBox({ timeout: 2_000 }).catch(() => null)
    if (box !== null && box.height > 0) return
  }
  throw new Error('inbox-note: the notification note never painted a box after scrolling')
}

/** Open the viewer's ⋯ menu; the trigger owns `aria-expanded`. */
async function applyViewerMenuOpen(page) {
  const trigger = page.getByTestId('cwi-more')
  await trigger.click()
  await page.getByTestId('cwi-menu').waitFor({ timeout: 10_000 })
  if (await trigger.getAttribute('aria-expanded') !== 'true') {
    throw new Error('viewer-menu-open: the trigger did not report aria-expanded=true')
  }
}

async function resetViewerMenuOpen(page) {
  await page.keyboard.press('Escape')
  await page.getByTestId('cwi-menu').waitFor({ state: 'detached', timeout: 10_000 })
}

const STATE_APPLY = Object.freeze({
  'panel:menu-open': applyPanelMenuOpen,
  'panel:filter-active': applyFilterActive,
  'panel:resolved-expanded': applyResolvedExpanded,
  'panel:tab-focus': applyTabFocus,
  'inbox:note': applyInboxNote,
  'viewer:menu-open': applyViewerMenuOpen,
})

const STATE_RESET = Object.freeze({
  'panel:menu-open': resetPanelMenuOpen,
  'panel:filter-active': resetFilterActive,
  'panel:resolved-expanded': resetResolvedExpanded,
  'viewer:menu-open': resetViewerMenuOpen,
})

/** Put the surface into the shot's state and prove it before the shutter. */
async function applyState(page, shot) {
  if (shot.state === 'default') return
  const apply = STATE_APPLY[`${shot.surface}:${shot.state}`]
  if (apply === undefined) throw new Error(`unknown state: ${shot.surface}:${shot.state}`)
  await apply(page)
}

/** Leave the surface as the next shot expects it. */
async function resetState(page, shot) {
  const reset = STATE_RESET[`${shot.surface}:${shot.state}`]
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
    surface: shot.surface,
    viewport: { width: shot.width, height: shot.height },
    theme: shot.theme,
    state: shot.state,
    sha256: sha256File(file),
    logicalSize: { width: shot.width, height: shot.height },
    pixelSize: pngPixelSize(file),
  }
}

/** Set the viewport, enter the surface, arm the state, prove it, shoot, reset. */
async function captureShot({ page, shot, phase, outDir }) {
  await page.setViewportSize({ width: shot.width, height: shot.height })
  await settleFrame(page)
  await prepareSurface(page, shot.surface)
  // The viewer needs the panel to open it, then the narrow overlay removed so
  // the conversation view is what the shot actually shows.
  const hideSidebar = shot.surface === 'viewer' && shot.width <= SIDEBAR_OVERLAY_MAX_WIDTH
  if (hideSidebar) await collapseRightSidebar(page)
  try {
    await applyState(page, shot)
    await settleFrame(page)
    await assertSurface(page, shot)
    const file = join(outDir, fileName(shot, phase))
    await page.screenshot({ path: file, animations: 'disabled' })
    await resetState(page, shot)
    return imageRecord(file, shot)
  } finally {
    if (hideSidebar) await expandRightSidebar(page)
  }
}

/**
 * Shoot one surface's column for one theme. The surface is entered once, then
 * its viewports and named states are captured in matrix order.
 */
async function captureSurface({ page, surface, theme, phase, outDir, interfaces }) {
  const shots = shotsFor(theme, interfaces).filter((shot) => shot.surface === surface)
  if (shots.length === 0) return []
  const images = []
  for (const shot of shots) {
    images.push(await captureShot({ page, shot, phase, outDir }))
  }
  return images
}

/** Shoot one theme's column of the matrix and return its manifest entries. */
async function captureTheme({ chromium, host, theme, phase, outDir, interfaces, state }) {
  const context = await chromium.newContext(contextOptions(theme))
  try {
    const page = await openCapturePage({ context, host, consoleLines: state.consoleLines })
    state.page = page
    if (theme === 'dark') await assertDarkTheme(page)
    const images = []
    for (const surface of interfaces) {
      images.push(...await captureSurface({ page, surface, theme, phase, outDir, interfaces }))
    }
    return images
  } finally {
    await context.close().catch(() => {})
  }
}

/**
 * The panel is photographed in its own page per theme. Starting the viewer
 * conversation renames the host session, and that title is painted in the left
 * sidebar of every later screenshot; a panel image must not depend on whether
 * another surface ran first, or its dark cell stops matching its light cell.
 */
const PANEL_ONLY = Object.freeze(['panel'])

/** Below this width the host right sidebar overlays the conversation view. */
const SIDEBAR_OVERLAY_MAX_WIDTH = 390

/** Split the requested surfaces into the self-contained panel pass and the rest. */
function surfacePasses(interfaces) {
  const panel = interfaces.filter((surface) => PANEL_ONLY.includes(surface))
  const rest = interfaces.filter((surface) => !PANEL_ONLY.includes(surface))
  return [panel, rest].filter((pass) => pass.length > 0)
}

async function captureThemes({ chromium, host, phase, outDir, interfaces, state }) {
  const images = []
  for (const pass of surfacePasses(interfaces)) {
    for (const theme of THEMES) {
      images.push(...await captureTheme({ chromium, host, theme, phase, outDir, interfaces: pass, state }))
    }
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

function commandLine(phase, interfaces, outArg) {
  return `node scripts/lanes/ui-capture.mjs --phase ${phase} --interface ${interfaces.join(',')} --out ${outArg}`
}

function buildManifest({ run, host, images, phase, interfaces, outArg }) {
  return {
    formatVersion: 1,
    phase,
    command: commandLine(phase, interfaces, outArg),
    interfaces,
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
function finishCapture({ run, host, images, phase, interfaces, outArg, outDir }) {
  const problems = imageProblems(images)
  if (problems.length > 0) throw new Error(problems.join('; '))
  const manifest = buildManifest({ run, host, images, phase, interfaces, outArg })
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
  model.setHandler(() => text(VIEWER_SESSION_REPLY))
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
  PRIMARY_SESSION_ID = session.sessionId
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

async function capture({ phase, interfaces, outArg, outDir }) {
  const run = await prepareRun({ phase, outArg, outDir })
  const state = { page: undefined, consoleLines: [] }
  let model
  let host
  let browser
  const uninstall = installSignalCleanup(() => closeLane({ browser, host, model }))
  try {
    const started = await startScriptedHost()
    model = started.model
    host = started.host
    await seedPrimaryProject(host)
    browser = await run.chromium.launch({ headless: true })
    const images = await captureThemes({ chromium: browser, host, phase, outDir, interfaces, state })
    return finishCapture({ run, host, images, phase, interfaces, outArg, outDir })
  } catch (error) {
    await reportFailure(state, error)
    throw error
  } finally {
    uninstall()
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
    console.log('usage: node scripts/lanes/ui-capture.mjs --phase <before|after> [--interface <name,all>] [--out <dir>]')
    return
  }
  const outDir = resolve(root, options.out)
  // The manifest records the argument a reviewer can paste again.
  const outArg = manifestPath(outDir)
  try {
    const manifest = await capture({ phase: options.phase, interfaces: options.interfaces, outArg, outDir })
    printRun(manifest, outDir)
  } finally {
    cleanupWorkRoot()
  }
}

runCli(import.meta.url, main, 'ui-capture')
