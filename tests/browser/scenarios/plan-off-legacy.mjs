/** superAgent-off host: the legacy Cowork panel stays unchanged and no plan route answers. */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import { ensurePanel } from './shared.mjs'

async function scenarioLegacyPanel(page, fixtures) {
  const panel = await ensurePanel(page)
  assert.equal(await page.getByTestId('plan-panel').count(), 0, 'the off host renders no plan panel')
  assert.equal(await page.getByTestId('plan-views').count(), 0, 'the off host renders no plan views')
  assert.equal(await panel.isVisible(), true, 'the legacy Cowork panel is visible')
  const probe = await page.evaluate(async (sessionId) => {
    const snapshot = await fetch(`/api/cowork/snapshot?sessionId=${encodeURIComponent(sessionId)}`)
    const text = await snapshot.text()
    let planShape = false
    try {
      const body = JSON.parse(text)
      planShape = Array.isArray(body.plans) && typeof body.seq === 'number'
    } catch {
      planShape = false
    }
    return { status: snapshot.status, planShape }
  }, fixtures.primarySessionId)
  assert.equal(probe.planShape, false, 'the snapshot route is not mounted with superAgent off')
}

export async function runPlanOffLegacy(page, fixtures) {
  await check('superAgent off keeps the legacy panel and mounts no plan snapshot route', () => scenarioLegacyPanel(page, fixtures))
}
