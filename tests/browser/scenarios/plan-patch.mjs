/** superAgent-on host: the DAG patch preview rejects, applies and retries through real routes. */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import { waitForPlanViews, waitForSnapshot } from './plan-shared.mjs'

async function scenarioPatchPreview(page) {
  await waitForPlanViews(page)
  await page.getByTestId('dag-patch-preview-toggle').waitFor({ timeout: 10_000 })
  await page.getByTestId('dag-patch-preview-toggle').click()
  const bar = page.getByTestId('dag-patch')
  await bar.waitFor()
  assert.match(await bar.innerText(), /收件箱截图基线拆成两步/)
  assert.equal(await page.getByTestId('dag-patch-counts').innerText(), '新增 3 · 修改 0 · 取消 1')
  assert.equal(await page.getByTestId('dag-node-T2').getAttribute('data-diff'), 'removed')
  for (const id of ['T2a', 'T2b', 'T5']) {
    assert.equal(await page.getByTestId(`dag-node-${id}`).getAttribute('data-diff'), 'added')
  }
  await page.getByTestId('dag-node-T2a').click()
  await page.getByTestId('dag-detail').waitFor({ timeout: 5_000 })
  assert.match(await page.getByTestId('dag-detail').innerText(), /补丁新增/)
  await page.locator('.cwl-dag-dep-chip').first().click()
  await page.getByTestId('dag-detail-close').click()
  await page.getByTestId('dag-patch-toggle').click()
  await page.getByTestId('dag-node-T2a').waitFor({ state: 'detached' })
  await page.getByTestId('dag-patch-preview-toggle').click()
  await page.getByTestId('dag-node-T2a').waitFor()
}

async function scenarioPatchRejectAndApply(page) {
  // A failed reject keeps the proposal and shows the mapped error receipt.
  let failResolve = true
  await page.route('**/api/cowork/inbox/*/resolve', async (route) => {
    if (!failResolve) return route.continue()
    failResolve = false
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'internal', message: 'resolve fixture boom' } }),
    })
  })
  await page.getByTestId('dag-patch-reject').click()
  await page.getByTestId('plan-action-error').waitFor({ timeout: 10_000 })
  await page.unroute('**/api/cowork/inbox/*/resolve')
  const rejected = waitForSnapshot(page)
  await page.getByTestId('dag-patch-reject').click()
  await rejected
  await page.getByTestId('plan-action-error').waitFor({ state: 'detached' })

  // Applying the remaining proposal succeeds, then the snapshot reload fails
  // once and retry recovers the updated graph.
  let failSnapshot = true
  await page.route('**/api/cowork/snapshot*', async (route) => {
    if (!failSnapshot) return route.continue()
    failSnapshot = false
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'internal', message: 'snapshot fixture boom' } }),
    })
  })
  await page.getByTestId('dag-patch-apply').click()
  await page.getByTestId('plan-error').waitFor({ timeout: 10_000 })
  await page.unroute('**/api/cowork/snapshot*')
  let failTimeline = true
  await page.route('**/api/cowork/plans/*/timeline*', async (route) => {
    if (!failTimeline) return route.continue()
    failTimeline = false
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'internal', message: 'timeline fixture boom' } }),
    })
  })
  await page.getByTestId('plan-retry').click()
  await waitForPlanViews(page)
  await page.unroute('**/api/cowork/plans/*/timeline*')
  await page.getByTestId('dag-node-T2a').waitFor({ timeout: 10_000 })
  assert.equal(await page.getByTestId('dag-node-T2').getAttribute('data-status'), 'cancelled')
  for (const id of ['T2a', 'T2b', 'T5']) {
    assert.equal(await page.getByTestId(`dag-node-${id}`).getAttribute('data-status'), 'pending')
  }
  assert.equal(await page.getByTestId('dag-patch').count(), 0)
}

export async function runPlanPatch(page) {
  await check('the DAG patch preview shows the overlay and hides back to the original graph', () => scenarioPatchPreview(page))
  await check('reject and apply resolve the proposals through the host and a failed reload retries', () => scenarioPatchRejectAndApply(page))
}
