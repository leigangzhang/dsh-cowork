/** Journey over panel live refresh: another session writes, the current main area must update. */
import assert from 'node:assert/strict'
import { check, recordTiming } from '../support/checks.mjs'
import { BROWSER_REQUESTS, BROWSER_TOPICS } from '../fixtures.mjs'
import {
  createSessionIn,
  engageSession,
  ensureInboxVisible,
  ensurePanel,
  refreshCowork,
  requestRow,
  waitForOverview,
} from './shared.mjs'

/**
 * The observation window for a change written by another session. The panel has
 * no readiness event to wait on, so the check watches the DOM for this bounded
 * window and then reads the API to prove the write landed; exceeding the window
 * is the L7 reproduction, not a flaky wait.
 */
const REFRESH_OBSERVATION_MS = 3_000

/** The page's own timing of one GET route, measured in the browser. */
async function measureRoute(page, path) {
  return page.evaluate(async (url) => {
    const started = performance.now()
    const response = await fetch(url)
    await response.json()
    return Math.round(performance.now() - started)
  }, path)
}

/** Record three samples of the overview and inbox routes the panel reads. */
async function recordApiTimings(page, sessionId) {
  const query = `sessionId=${encodeURIComponent(sessionId)}`
  for (const [metric, path] of [
    ['overviewMs', `/api/cowork.overview?${query}`],
    ['inboxMs', `/api/cowork.inbox?${query}`],
  ]) {
    for (let index = 0; index < 3; index += 1) recordTiming(metric, await measureRoute(page, path))
  }
}

/**
 * Resolve one request as the master while the panel shows a second Session.
 *
 * The route is the real panel API; only the caller identity differs from the
 * one the visible panel would send.
 */
async function resolveAsMaster(page, sessionId, requestId) {
  return page.evaluate(async ({ sessionId: actor, requestId: card }) => {
    const response = await fetch('/api/cowork.inbox.resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: actor, requestId: card, action: 'allow' }),
    })
    return { status: response.status, body: await response.json() }
  }, { sessionId, requestId })
}

/** The inbox item status the API reports for one request id. */
async function apiItemStatus(page, sessionId, requestId) {
  return page.evaluate(async ({ actor, card }) => {
    const response = await fetch(`/api/cowork.inbox?sessionId=${encodeURIComponent(actor)}`)
    const body = await response.json()
    const item = (body.items ?? []).find((entry) => entry.requestId === card)
    return item?.status ?? null
  }, { actor: sessionId, card: requestId })
}

/**
 * L7 reproduction: a change written by another session does not appear in the
 * current main area without a manual refresh.
 *
 * The panel is bound to a second Session while the master resolves a pending
 * request. The route reports the new status, but the visible card keeps its
 * pre-change state for the observation window. R11 turns this into a passing
 * `panel-live-refresh` check, at which point this check fails and the
 * reproduction row is deleted.
 */
async function scenarioPanelLiveRefresh(page, fixtures) {
  const secondSessionId = await createSessionIn(page, fixtures.primaryWorkspaceId, 'primary-repo')
  await engageSession(page, '自动刷新复现')
  await ensurePanel(page)
  await waitForOverview(page)
  await ensureInboxVisible(page)
  const row = requestRow(page, BROWSER_REQUESTS.refresh)
  await row.waitFor({ timeout: 15_000 })
  const before = await row.getAttribute('data-status')
  assert.equal(before, 'pending', 'the refresh card starts pending')
  await recordApiTimings(page, secondSessionId)

  const beforeStatus = await apiItemStatus(page, secondSessionId, BROWSER_REQUESTS.refresh)
  assert.equal(beforeStatus, 'pending', `the refresh card must start pending, got ${String(beforeStatus)}`)
  const written = await resolveAsMaster(page, fixtures.primarySessionId, BROWSER_REQUESTS.refresh)
  assert.equal(written.status, 200, `the master write must land, got ${written.status} ${JSON.stringify(written.body)}`)
  assert.equal(await apiItemStatus(page, secondSessionId, BROWSER_REQUESTS.refresh), 'allowed', 'the API reports the new status')
  const updated = await page.waitForFunction((selector) => {
    const card = document.querySelector(selector)
    return card !== null && card.getAttribute('data-status') !== 'pending'
  }, `[data-testid="cw-inbox-item"][data-request-id="${BROWSER_REQUESTS.refresh}"]`, { timeout: REFRESH_OBSERVATION_MS })
    .then(() => true)
    .catch(() => false)
  if (updated) recordTiming('refreshMs', REFRESH_OBSERVATION_MS)
  assert.equal(updated, false, 'the panel showed the change without a manual refresh')
  assert.equal(await row.getAttribute('data-status'), 'pending', 'the visible card keeps the stale status')
  // Switching sessions performs the manual refresh the reproduction describes.
  await page.locator(`[data-row-key="session:${fixtures.primarySessionId}"]`).click()
  await refreshCowork(page)
  await waitForOverview(page)
}

/**
 * Run the live-refresh journey.
 *
 * The single check states the current behaviour: a change written by another
 * session is not visible without a manual refresh. Its detail carries the
 * reproduction fragment so `npm run test:reproductions` can match it.
 */
export async function runPanelRefresh(page, fixtures) {
  await check("the panel does not show another session change without a manual refresh", () => scenarioPanelLiveRefresh(page, fixtures), 'no auto refresh')
}
