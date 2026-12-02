/** Journey over the wide/narrow panel layout. */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import { ensurePanel, waitForOverview } from './shared.mjs'

/** Wide/narrow host layout and the narrow inbox focus pane. */
async function scenarioLayoutAndFilter(page) {
  await ensurePanel(page)
  await waitForOverview(page)
  assert.equal(await page.getByTestId('cw-panel').getAttribute('data-width-mode'), 'wide')
  assert.equal(await page.locator('.cw-columns').count(), 1)
  await page.getByRole('button', { name: '分栏' }).click()
  await page.getByTestId('cw-panel').waitFor({ state: 'visible' })
  await page.waitForFunction(() => document.querySelector('[data-testid="cw-panel"]')?.getAttribute('data-width-mode') === 'narrow')
  assert.equal(await page.getByTestId('cw-needs-you-banner').isVisible(), true)
}

/** Run the layout journey; it leaves the panel narrow for the later filter journey. */
export async function runPanelLayout(page) {
  await check('the panel switches to the narrow sidebar layout and offers the inbox focus pane', () => scenarioLayoutAndFilter(page))
}
