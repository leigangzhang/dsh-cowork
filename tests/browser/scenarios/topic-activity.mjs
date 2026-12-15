/** superAgent-on host: the activity stream groups by day, filters, links and revokes interjections. */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import { backToPlan, openActivityPage, openPanelTab } from './topic-shared.mjs'

const ROWS = '.cwl-act-row'

async function scenarioActivityStream(page) {
  await openActivityPage(page)
  const rows = page.getByTestId('activity-stream').locator(ROWS)
  assert.equal(await rows.count(), 7)
  const more = page.getByTestId('activity-more')
  await more.waitFor({ timeout: 5_000 })
  assert.match(await more.innerText(), /更早 \d+ 条/)
  await more.click()
  await page.getByTestId('activity-more').waitFor({ state: 'detached', timeout: 5_000 })
  const total = await rows.count()
  assert.ok(total > 7, 'expanding shows the older rows')
  const dayTexts = await page.locator('.cwl-act-day').allInnerTexts()
  assert.ok(dayTexts.some((text) => text.includes('今天')), `today appears in ${dayTexts.join(' | ')}`)
  assert.ok(dayTexts.some((text) => text.includes('昨天')), `yesterday appears in ${dayTexts.join(' | ')}`)

  await page.getByTestId('activity-filter-rule').click()
  assert.equal(await page.locator(`${ROWS}:not([data-category="rule"])`).count(), 0)
  assert.ok(await rows.count() > 0)
  await page.getByTestId('activity-filter-asset').click()
  assert.ok(await page.locator(`${ROWS}[data-category="asset"]`).count() > 0)
  await page.locator(`${ROWS}[data-category="asset"]`).first().getByRole('button', { name: '查看' }).click()
  // A document target switches the panel to 工作项 and opens the document;
  // return to the activity stream before filtering again.
  await page.getByTestId('panel-tab-documents').waitFor({ timeout: 10_000 })
  await page.getByTestId('document-tab').waitFor({ timeout: 15_000 })
  assert.equal(await page.getByTestId('document-path').innerText(), 'docs/p2-board.md')
  await page.getByTestId('panel-tab-activity').click()
  await page.getByTestId('activity-stream').waitFor({ timeout: 15_000 })
  await page.getByTestId('activity-filter-plan').click()
  assert.ok(await page.locator(`${ROWS}[data-category="plan"]`).count() > 0)
  await page.getByTestId('activity-filter-all').click()
  // The document detour may have reset the
  // stream's expansion; expand again so the interjection row is visible.
  const again = page.getByTestId('activity-more')
  if (await again.isVisible().catch(() => false)) {
    await again.click()
    await page.getByTestId('activity-more').waitFor({ state: 'detached', timeout: 5_000 })
  }

  const interjection = page.locator(ROWS, { hasText: '插话 · 新需求' }).first()
  await interjection.getByRole('button', { name: '计划' }).click()
  await page.getByTestId('panel-body-plan').waitFor({ state: 'visible', timeout: 10_000 })
  await page.getByTestId('panel-tab-activity').click()
  await page.getByTestId('activity-stream').waitFor({ timeout: 15_000 })
  const replan = page.locator(ROWS, { hasText: '补丁 r2 已生成' }).first()
  await replan.getByRole('button', { name: '收件箱' }).click()
  await page.getByTestId('panel-body-topics').waitFor({ state: 'visible', timeout: 10_000 })
  await page.getByTestId('topics-inbox-card-I-plan-patch-apply').waitFor({ timeout: 10_000 })
  await page.getByTestId('panel-tab-activity').click()
  await page.getByTestId('activity-stream').waitFor({ timeout: 15_000 })
  await backToPlan(page)
}

async function scenarioRevokeWithRetry(page) {
  await openActivityPage(page)
  let failNext = true
  await page.route('**/api/cowork/interjections/ij-browser-1/revoke', async (route) => {
    if (!failNext) return route.continue()
    failNext = false
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'internal', message: 'revoke fixture boom' } }),
    })
  })
  const requestRow = page.locator(ROWS, { hasText: '给面板加个活动页' }).first()
  await requestRow.getByRole('button', { name: '撤回' }).click()
  await page.locator('[data-testid^="activity-revoke-error-"]').first().waitFor({ timeout: 10_000 })
  await requestRow.waitFor()
  await page.unroute('**/api/cowork/interjections/ij-browser-1/revoke')
  await requestRow.getByRole('button', { name: '撤回' }).click()
  const revoked = page.locator(ROWS, { hasText: '插话 · 撤回' }).first()
  await revoked.waitFor({ timeout: 15_000 })
  assert.match(await revoked.innerText(), /已撤回：给面板加个活动页/)
  await backToPlan(page)
}

export async function runTopicActivity(page) {
  await check('the activity stream groups by day, filters categories and follows plan and inbox links', () => scenarioActivityStream(page))
  await check('a failed interjection revoke keeps the row with a receipt and retry revokes it', () => scenarioRevokeWithRetry(page))
}
