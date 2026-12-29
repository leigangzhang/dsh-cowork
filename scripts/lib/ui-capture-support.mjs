#!/usr/bin/env node
/**
 * Shared plumbing for the two browser evidence lanes.
 *
 * `browser-panel.mjs` (the coverage lane) and `ui-capture.mjs` (the panel
 * screenshot matrix) boot the same temporary host, dismiss the same first-run
 * dialogs, enter the Cowork panel the same way, and keep the same bounded page
 * diagnostics. This module owns that contract once so the two lanes cannot
 * drift; everything lane-specific (coverage collection, viewports, fixtures)
 * stays in the lane that needs it.
 */
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sanitizeEvidenceText } from './evidence-sanitize.mjs'

/** The first-run dialogs the host opens before any action is possible. */
const START_DIALOG = '开始使用'
const PREVIEW_DIALOG = '预览版说明'

// Keep the original rejection intact while the lane closes its resources.
const startupDiagnostics = new WeakMap()

/** Message of an unknown thrown value, without leaking its stack into output. */
export function errorMessage(error) {
  return startupDiagnostics.get(error) ?? (error instanceof Error ? error.message : 'non-Error rejection')
}

/** Fault controls consume failures before the CLI catch, so both paths use this reporter. */
export function reportCliFailure(label, error) {
  const diagnostic = startupDiagnostics.has(error) || !(error instanceof Error)
  const prefix = process.env.GITHUB_ACTIONS === 'true' && diagnostic ? '::error::' : ''
  console.error(`${prefix}FAIL ${label}: ${errorMessage(error)}`)
  process.exitCode = 1
}

/** Whether the module at `importMetaUrl` was started directly with `node`. */
export function isEntryPoint(importMetaUrl) {
  const entry = process.argv[1]
  return entry !== undefined && resolve(entry) === fileURLToPath(importMetaUrl)
}

/**
 * Run a lane's `main` only for a direct invocation; a rejection prints the
 * lane's failure line and sets exit code 1 instead of an unhandled rejection.
 *
 * @param {string} importMetaUrl The lane module's own `import.meta.url`.
 * @param {() => Promise<void>} main The lane entry point.
 * @param {string} label Lane name used in the `FAIL <label>:` line.
 */
export function runCli(importMetaUrl, main, label) {
  if (isEntryPoint(importMetaUrl) !== true) return
  main().catch((error) => reportCliFailure(label, error))
}

/**
 * Forward page errors and warnings to the lane's bounded sink.
 *
 * @param {import('playwright').Page} page The page to watch.
 * @param {{onPageError: (message: string) => void, onConsole: (type: string, text: string) => void}} sink
 *   Lane-owned collectors; each one keeps its own bound.
 */
export function watchPage(page, sink) {
  page.on('pageerror', (error) => { sink.onPageError(error.message) })
  page.on('console', (message) => {
    if (message.type() !== 'error' && message.type() !== 'warning') return
    sink.onConsole(message.type(), message.text())
  })
}

/** Dismiss the first preview notice; the locator handler owns the start dialog. */
export async function dismissFirstRun(page) {
  const preview = page.getByRole('dialog', { name: PREVIEW_DIALOG })
  if ((await preview.count()) > 0) {
    await preview.getByText('继续', { exact: true }).click()
    await preview.waitFor({ state: 'hidden' })
  }
}

/** Let Playwright answer the keyless "开始使用" dialog whenever it blocks an action. */
export async function handleStartDialog(page) {
  await page.addLocatorHandler(page.getByRole('dialog', { name: START_DIALOG }), async (dialog) => {
    const close = dialog.getByRole('button', { name: '关闭' })
    if ((await close.count()) > 0) await close.click()
  })
}

/**
 * Open the Cowork tab in the right sidebar, via the footer entry when it is not
 * already the visible tab.
 *
 * @param {import('playwright').Page} page The loaded host page.
 * @param {number} timeoutMs Upper bound for the footer entry and the panel.
 * @param {string} [panelTestId] Root expected for the host configuration.
 */
export async function openCoworkPanel(page, timeoutMs, panelTestId = 'cw-panel') {
  await enterPanel(page, timeoutMs, panelTestId, {})
}

async function enterPanel(page, timeoutMs, panelTestId, startup) {
  startup.stage = 'panel-check'
  const panel = page.getByTestId(panelTestId)
  if (await panel.isVisible().catch(() => false)) return
  startup.stage = 'footer-wait'
  const footer = page.getByRole('button', { name: '打开 Cowork 面板' })
  await footer.waitFor({ timeout: timeoutMs })
  startup.stage = 'footer-click'
  await footer.click()
  startup.stage = 'panel-wait'
  await panel.waitFor({ timeout: timeoutMs })
}

function startupDiagnostic(error, panelTestId, startup) {
  const root = panelTestId === 'cw-panel' || panelTestId === 'plan-panel' ? panelTestId : 'other'
  const kind = error.name === 'TimeoutError' ? 'timeout' : 'error'
  return `panel startup stage=${startup.stage} root=${root} kind=${kind} pageErrors=${startup.pageErrors} httpErrors=${startup.httpErrors}`
}

/**
 * Load the host page and enter the Cowork panel: the sequence both lanes need
 * after their context, listeners and (for coverage) the JS-coverage start.
 *
 * @param {import('playwright').Page} page The page to navigate.
 * @param {{authenticatedUrl: string}} host The started temporary host.
 * @param {number} panelTimeoutMs Upper bound for entering the panel.
 * @param {string} [panelTestId] Root expected for the host configuration.
 * @returns {Promise<import('playwright').Page>} The same page.
 */
export async function openHostPage(page, host, panelTimeoutMs, panelTestId = 'cw-panel') {
  const startup = { stage: 'navigation', pageErrors: 0, httpErrors: 0 }
  const onPageError = () => { startup.pageErrors += 1 }
  const onResponse = (response) => {
    if (response.status() >= 400) startup.httpErrors += 1
  }
  page.on('pageerror', onPageError)
  page.on('response', onResponse)
  try {
    await page.goto(host.authenticatedUrl, { waitUntil: 'domcontentloaded' })
    startup.stage = 'composer-wait'
    await page.locator('[data-composer-input][contenteditable="true"]').first().waitFor({ timeout: 30_000 })
    startup.stage = 'preview'
    await dismissFirstRun(page)
    await enterPanel(page, panelTimeoutMs, panelTestId, startup)
    return page
  } catch (error) {
    if (error instanceof Error) startupDiagnostics.set(error, startupDiagnostic(error, panelTestId, startup))
    throw error
  } finally {
    page.off('pageerror', onPageError)
    page.off('response', onResponse)
  }
}

/**
 * Write the bounded page diagnostics a failed lane needs: the screenshot at the
 * failure moment and the sanitized DOM.
 *
 * @param {import('playwright').Page} page The page that failed.
 * @param {string} target Directory that receives `screenshot.png` and `page.html`.
 * @param {boolean} [fullPage] Capture the whole scrollable page (coverage lane).
 */
export async function writePageDiagnostics(page, target, fullPage = false) {
  await page.screenshot({ path: join(target, 'screenshot.png'), fullPage }).catch(() => {})
  await page.content()
    .then((html) => writeFileSync(join(target, 'page.html'), sanitizeEvidenceText(html), 'utf8'))
    .catch(() => {})
}
