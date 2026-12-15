/** superAgent-on host: the topics page inline inbox expands cards, mixes history and retries writes. */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import { backToPlan, openTopicsPage } from './topic-shared.mjs'

async function scenarioInlineInbox(page) {
  await openTopicsPage(page)
  await page.getByTestId('topics-inbox-card-I-plan-blocker').waitFor({ timeout: 10_000 })
  await page.getByTestId('topics-inbox-card-I-plan-alert').waitFor()
  await page.getByTestId('topics-inbox-card-I-plan-patch-apply').waitFor()
  const inboxText = await page.getByTestId('topics-inbox').innerText()
  assert.match(inboxText, /收件箱 · 全部类型/)
  assert.match(inboxText, /统一收件箱 开工 T1/)
  assert.match(inboxText, /实时推送 轮换到续 1/)
  assert.match(inboxText, /列表视图 开工 T4/)
  assert.equal(await page.getByTestId('panel-tab-notifications').count(), 0)
  assert.equal(await page.getByTestId('cw-inbox').count(), 0)
  assert.equal(await page.getByTestId('cw-needs-you-banner').count(), 0)
  assert.equal(await page.getByTestId('topics-inbox-card-I-plan-blocker').getByTestId('topics-inbox-note-I-plan-blocker').isVisible(), true)
  assert.equal(await page.getByTestId('topics-inbox-action-I-plan-blocker-answer').isDisabled(), true)
  await page.getByTestId('topics-inbox-note-I-plan-blocker').fill('按消息时间')
  assert.equal(await page.getByTestId('topics-inbox-action-I-plan-blocker-answer').isEnabled(), true)
  await page.getByTestId('topics-inbox-open-I-plan-blocker').click()
  await page.getByTestId('topics-feedback').waitFor({ timeout: 10_000 })
  await page.getByTestId('topics-inbox-open-I-plan-blocker').waitFor({ state: 'detached', timeout: 10_000 })
  await backToPlan(page)
}

async function scenarioInboxRetry(page) {
  await openTopicsPage(page)
  let failNext = true
  await page.route('**/api/cowork/inbox/I-plan-alert/resolve', async (route) => {
    if (!failNext) return route.continue()
    failNext = false
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'internal', message: 'resolve fixture boom' } }),
    })
  })
  await page.getByTestId('topics-inbox-action-I-plan-alert-requeue').click()
  await page.getByTestId('topics-inbox-error').waitFor({ timeout: 10_000 })
  assert.match(await page.getByTestId('topics-inbox-error').innerText(), /服务器内部错误/)
  await page.getByTestId('topics-inbox-card-I-plan-alert').waitFor()
  await page.unroute('**/api/cowork/inbox/I-plan-alert/resolve')
  await page.getByTestId('topics-inbox-retry').click()
  await page.getByTestId('topics-inbox-card-I-plan-alert').waitFor({ state: 'detached', timeout: 15_000 })
  await page.getByTestId('topics-inbox-done-I-plan-alert').waitFor({ timeout: 15_000 })
  assert.match(await page.getByTestId('topics-inbox-resolution-I-plan-alert').innerText(), /重新派发/)
  await backToPlan(page)
}

export async function runTopicInbox(page) {
  await check('the inline inbox shows pending cards, notes and mixed notifications without a notification area', () => scenarioInlineInbox(page))
  await check('a failed inbox write keeps the card with a Chinese receipt and retry resolves it', () => scenarioInboxRetry(page))
}
