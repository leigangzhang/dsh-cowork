/** Work-item failure journeys: SSE degradation, mapped error copy, and the system reply for undelivered comments. */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import {
  artifactCard,
  backToTopicTab,
  chainState,
  openArtifactViewer,
  openRail,
  openWorkItemTab,
} from './shared.mjs'

/** an interrupted work-item stream keeps the list and retries from its notice. */
async function scenarioListDisconnect(page) {
  await page.route('**/api/cowork.artifact.events*', route => route.abort())
  await openWorkItemTab(page)
  const card = await artifactCard(page)
  assert.equal(await card.isVisible(), true)
  const notice = page.getByTestId('cwi-list-sse')
  await notice.waitFor({ timeout: 30_000 })
  assert.match(await notice.innerText(), /实时更新中断，点击重试/)
  await page.unroute('**/api/cowork.artifact.events*')
  await page.getByTestId('cwi-list-sse-retry').click()
  await notice.waitFor({ state: 'detached', timeout: 15_000 })
  await backToTopicTab(page)
}

/** a failed write shows the Chinese copy for its contract error code, not the raw code. */
async function scenarioErrorCodeCopy(page) {
  await openWorkItemTab(page)
  await openArtifactViewer(page)
  await openRail(page)
  await page.route('**/api/cowork.artifact.status*', async (route) => {
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: { code: 'stale_revision', message: 'raw stale detail' } }),
    })
  })
  try {
    await page.getByTestId('cwi-confirm').click()
    const receipt = page.getByTestId('cwi-rail-receipt')
    await receipt.filter({ hasText: '确认失败：文档已被改动，请重新选择' }).waitFor({ timeout: 10_000 })
    assert.doesNotMatch(await receipt.innerText(), /raw stale detail/)
  } finally {
    await page.unroute('**/api/cowork.artifact.status*')
  }
  await page.getByTestId('cwi-back').click()
  await page.getByTestId('cwi-viewer').waitFor({ state: 'detached', timeout: 10_000 })
  await backToTopicTab(page)
}

/** an undelivered comment batch renders a system reply with the mapped reason and its retry action. */
async function scenarioSystemReply(page) {
  await page.route('**/api/cowork.artifact.detail*', async (route) => {
    try {
      const response = await route.fetch()
      const body = await response.json()
      body.dispatches = [...(body.dispatches ?? []), {
        dispatchId: 'dispatch-browser-system-reply',
        state: 'failed',
        commentIds: [chainState.threadId],
        errorCode: 'unknown_thread',
        updatedAt: '2099-01-01T00:00:00.000Z',
      }]
      await route.fulfill({ status: response.status(), contentType: 'application/json', body: JSON.stringify(body) })
    } catch (error) {
      // The viewer aborts an in-flight detail refresh; the late fulfil then
      // rejects as already handled. The aborted request needs no injection,
      // while any other handler failure must still surface.
      if (error instanceof Error && error.message.includes('Route is already handled')) return
      throw error
    }
  })
  try {
    await openWorkItemTab(page)
    await openArtifactViewer(page)
    await openRail(page)
    await page.getByTestId('cwi-resolved-line').click()
    const thread = page.locator(`[data-testid="cwi-thread"][data-thread-id="${chainState.threadId}"]`)
    await thread.waitFor({ timeout: 10_000 })
    const reply = thread.getByTestId('cwi-system-reply')
    await reply.waitFor({ timeout: 10_000 })
    assert.match(await reply.innerText(), /这条批注没有送达主题会话：批注不存在/)
    assert.equal(await thread.getByTestId('cwi-dispatch-retry').isVisible(), true)
  } finally {
    // Keep the injection installed until the viewer is closed: closing cancels
    // any in-flight detail refresh, and unrouting first leaves its handler to
    // fulfil a request Playwright already dropped.
    await page.getByTestId('cwi-back').click()
    await page.getByTestId('cwi-viewer').waitFor({ state: 'detached', timeout: 10_000 })
    await page.unroute('**/api/cowork.artifact.detail*')
    await backToTopicTab(page)
  }
}

/** Run the failure journeys in the shared seeded project. */
export async function runWorkItemErrors(page) {
  await check('an interrupted stream keeps the list visible and retries from its notice', () => scenarioListDisconnect(page))
  await check('a failed panel write shows the Chinese copy for its error code', () => scenarioErrorCodeCopy(page))
  await check('an undelivered comment batch shows a system reply with the mapped reason and retry', () => scenarioSystemReply(page))
}
