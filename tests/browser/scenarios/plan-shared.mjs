/** Shared helpers for the real-host plan page journeys. */
import assert from 'node:assert/strict'
import { BROWSER_PLAN } from '../fixtures.mjs'

/** Wait for the plan panel, opening the Cowork tab through the footer entry when needed. */
export async function ensurePlanPanel(page) {
  const panel = page.getByTestId('plan-panel')
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (await panel.isVisible().catch(() => false)) return panel
    const footer = page.getByRole('button', { name: '打开 Cowork 面板' })
    if (await footer.isVisible().catch(() => false)) await footer.click({ timeout: 5_000 }).catch(() => {})
    const settled = await panel.waitFor({ timeout: Math.min(2_000, Math.max(1, deadline - Date.now())) })
      .then(() => true)
      .catch(() => false)
    if (settled) return panel
  }
  throw new Error('the plan panel did not become visible within 20s')
}

/** Wait for the plan views widget under the plan page. */
export async function waitForPlanViews(page) {
  await ensurePlanPanel(page)
  await page.getByTestId('plan-views').waitFor({ timeout: 15_000 })
}

/** Wait for the snapshot GET a page action triggers. */
export function waitForSnapshot(page) {
  return page.waitForResponse((response) => {
    try {
      return new URL(response.url()).pathname === '/api/cowork/snapshot'
        && response.request().method() === 'GET'
    } catch {
      return false
    }
  }, { timeout: 15_000 })
}

/** The plan page's own surface: no legacy inbox list, notification or topic bar. */
export async function assertNoLegacyPanelSurface(page) {
  assert.equal(await page.getByTestId('cw-panel').count(), 0, 'the plan page renders no legacy panel root')
  assert.equal(await page.locator('.cw-group').count(), 0, 'the plan page renders no topic groups')
  assert.equal(await page.getByTestId('cw-inbox').count(), 0, 'the plan page renders no inbox list')
  assert.equal(await page.locator('.cw-tabs').count(), 0, 'the plan page renders no topic tab bar')
}

/** Re-export the stable plan fixture ids for scenario modules. */
export { BROWSER_PLAN }
