/** Journeys over the inbox cards: four request kinds, failures, notes, and the actor rule. */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import { BROWSER_REQUESTS } from '../fixtures.mjs'
import {
  createSessionIn,
  engageSession,
  ensureInboxVisible,
  ensurePanel,
  ensureTopicList,
  refreshCowork,
  requestRow,
  resolveRequest,
  waitForOverview,
  waitForPost,
  PATH_INBOX,
  PATH_INBOX_OPEN,
  PATH_INBOX_RESOLVE,
} from './shared.mjs'

/** All four request kinds, both actions of each kind, and write failure retention. */
async function scenarioInboxActions(page) {
  await ensurePanel(page)
  await ensureInboxVisible(page)
  const clear = page.getByTestId('cw-inbox-filter-clear')
  if (await clear.isVisible().catch(() => false)) {
    await clear.click()
    await clear.waitFor({ state: 'detached' })
  }
  const ids = BROWSER_REQUESTS

  const reviewReturn = requestRow(page, ids.reviewReturn)
  await reviewReturn.waitFor()
  await reviewReturn.locator('[data-testid="cw-inbox-comment"]').fill('请补充截图')
  const returnResponse = await resolveRequest(page, ids.reviewReturn, 'return')
  const returnBody = await returnResponse.json()
  assert.equal(returnBody.item.status, 'returned')
  assert.equal(returnResponse.request().postDataJSON().comment, '请补充截图')
  assert.equal(typeof returnBody.promptError, 'string', 'the fixture topic has no real Session, so the wake-up must report a warning')
  await requestRow(page, ids.reviewReturn)
    .locator('[data-testid="cw-inbox-receipt"][data-kind="warn"]')
    .waitFor({ timeout: 10_000 })

  const passResponse = await resolveRequest(page, ids.reviewPass, 'pass')
  assert.equal((await passResponse.json()).item.status, 'passed')

  const denyResponse = await resolveRequest(page, ids.authDeny, 'deny')
  assert.equal((await denyResponse.json()).item.status, 'denied')

  const allowResponse = await resolveRequest(page, ids.authAllow, 'allow')
  assert.equal((await allowResponse.json()).item.status, 'allowed')

  const skipResponse = await resolveRequest(page, ids.questionSkip, 'skip')
  assert.equal((await skipResponse.json()).item.status, 'skipped')

  const submitRow = requestRow(page, ids.questionSubmit)
  await submitRow.waitFor()
  const submitButton = submitRow.locator('[data-testid="cw-inbox-action"][data-action="submit"]')
  assert.equal(await submitButton.isDisabled(), true, 'submit is disabled before both answers')
  await submitRow.locator('[data-testid="cw-inbox-option"][data-option-id="o1"]').click()
  await submitRow.getByRole('button', { name: '下一题' }).click()
  assert.equal(await submitButton.isDisabled(), true, 'submit stays disabled while the text answer is empty')
  await submitRow.locator('[data-testid="cw-inbox-answer"]').fill('补充说明')
  assert.equal(await submitButton.isEnabled(), true)
  const submitPromise = waitForPost(page, PATH_INBOX_RESOLVE)
  await submitButton.click()
  const submitResponse = await submitPromise
  const submitBody = await submitResponse.json()
  assert.equal(submitBody.item.status, 'answered')
  const submitPayload = submitResponse.request().postDataJSON()
  assert.deepEqual(submitPayload.answers, [
    { questionId: 'q1', selected: ['o1'] },
    { questionId: 'q2', text: '补充说明' },
  ])

  const multiRow = requestRow(page, ids.questionMulti)
  await multiRow.waitFor()
  const option = (id) => multiRow.locator(`[data-testid="cw-inbox-option"][data-option-id="${id}"]`)
  await option('m1').click()
  await option('m2').click()
  assert.equal(await option('m1').getAttribute('data-selected'), 'true')
  assert.equal(await option('m2').getAttribute('data-selected'), 'true')
  assert.equal(await option('m3').getAttribute('data-selected'), 'false')
  await option('m1').click()
  assert.equal(await option('m1').getAttribute('data-selected'), 'false', 'a multi option toggles off')
  await option('m1').click()
  const multiPromise = waitForPost(page, PATH_INBOX_RESOLVE)
  await multiRow.locator('[data-testid="cw-inbox-action"][data-action="submit"]').click()
  const multiResponse = await multiPromise
  assert.equal((await multiResponse.json()).item.status, 'answered')
  const multiAnswers = multiResponse.request().postDataJSON().answers
  assert.equal(multiAnswers.length, 1)
  assert.deepEqual([...multiAnswers[0].selected].sort(), ['m1', 'm2'])

  const reviseRow = requestRow(page, ids.planRevise)
  await reviseRow.waitFor()
  await reviseRow.locator('[data-testid="cw-inbox-action"][data-action="revise"]').click()
  await reviseRow.locator('[data-testid="cw-inbox-comment"]').fill('请把场景拆小')
  const revisePromise = waitForPost(page, PATH_INBOX_RESOLVE)
  await reviseRow.locator('[data-testid="cw-inbox-action"][data-action="revise"]').click()
  const reviseResponse = await revisePromise
  assert.equal((await reviseResponse.json()).item.status, 'revise')
  assert.equal(reviseResponse.request().postDataJSON().comment, '请把场景拆小')

  const approveResponse = await resolveRequest(page, ids.planApprove, 'approve')
  assert.equal((await approveResponse.json()).item.status, 'approved')

  const errorRow = requestRow(page, ids.error)
  await errorRow.waitFor()
  await page.route(`**${PATH_INBOX_RESOLVE}`, async (route) => {
    const body = route.request().postDataJSON()
    if (body.requestId !== ids.error) {
      await route.continue()
      return
    }
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: { code: 'internal', message: 'fixture inbox boom' } }),
    })
  })
  const errorPromise = waitForPost(page, PATH_INBOX_RESOLVE)
  await errorRow.locator('[data-testid="cw-inbox-action"][data-action="allow"]').click()
  const errorResponse = await errorPromise
  assert.equal(errorResponse.status(), 500)
  await errorRow.locator('[data-testid="cw-inbox-receipt"][data-kind="error"]').filter({ hasText: 'fixture inbox boom' }).waitFor({ timeout: 10_000 })
  assert.equal(await errorRow.getAttribute('data-status'), 'pending')
  await page.unroute(`**${PATH_INBOX_RESOLVE}`)

  await page.locator('[data-testid="cw-inbox-note"][data-notice-kind="review-verdict"]').waitFor({ timeout: 10_000 })
}

/** A failed inbox read paints only the inbox area, and its retry recovers. */
async function scenarioInboxError(page) {
  await ensurePanel(page)
  await ensureInboxVisible(page)
  let failed = false
  await page.route(`**${PATH_INBOX}*`, async (route) => {
    const pathname = new URL(route.request().url()).pathname
    if (pathname !== PATH_INBOX || failed) {
      await route.continue()
      return
    }
    failed = true
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: { code: 'internal', message: 'inbox fixture boom' } }),
    })
  })
  await refreshCowork(page)
  const error = page.getByTestId('cw-inbox-error')
  await error.waitFor({ timeout: 10_000 })
  assert.match(await error.innerText(), /读取收件箱失败：inbox fixture boom/)
  await error.getByRole('button', { name: '重试' }).click()
  await page.locator('[data-testid="cw-inbox-item"]').first().waitFor({ timeout: 10_000 })
  await error.waitFor({ state: 'detached' })
  await page.unroute(`**${PATH_INBOX}*`)
}

/** A proposal note opens its file through the host, and a failure keeps a receipt. */
async function scenarioNoteOpen(page) {
  await ensurePanel(page)
  await ensureInboxVisible(page)
  const note = page.locator('[data-testid="cw-inbox-item"][data-item-kind="notification"]')
    .filter({ has: page.locator('[data-testid="cw-inbox-note"][data-notice-kind="proposal"]') })
  await note.waitFor({ timeout: 10_000 })
  const open = note.locator('[data-testid="cw-inbox-open"]')

  // The real host route reveals the proposal in the user's OS file browser.
  // That side effect is not client evidence (and pops a Finder window on every
  // run), so the lane stubs the reveal; the route contract is covered by
  // tests/panel/inbox-api.test.mjs.
  let opened = 0
  await page.route(`**${PATH_INBOX_OPEN}`, async (route) => {
    opened += 1
    if (opened === 1) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, opened: true }),
      })
      return
    }
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: { code: 'internal', message: 'open fixture boom' } }),
    })
  })
  const successPromise = waitForPost(page, PATH_INBOX_OPEN)
  await open.click()
  const successResponse = await successPromise
  assert.equal(successResponse.status(), 200)
  assert.equal(typeof successResponse.request().postDataJSON().noticeId, 'string')
  await note.locator('[data-testid="cw-inbox-receipt"][data-kind="ok"]').waitFor({ timeout: 10_000 })

  const failPromise = waitForPost(page, PATH_INBOX_OPEN)
  await open.click()
  assert.equal((await failPromise).status(), 500)
  await note.locator('[data-testid="cw-inbox-receipt"][data-kind="error"]').filter({ hasText: 'open fixture boom' }).waitFor({ timeout: 10_000 })
  await page.unroute(`**${PATH_INBOX_OPEN}`)
}

/**
 * L3 reproduction: an inbox card opened while the main area sits in another
 * active session is submitted as that other session.
 *
 * The second session is created through the real sidebar action and shares the
 * project root, so the panel lists the same cards while the resolve request
 * carries the second session's identity. The real service refuses it with
 * `403 inbox/not-member` and the panel keeps the card pending with an error
 * receipt. This check passes while that refusal still happens, so the runner
 * turns red the moment R10 fixes the actor rule.
 */
async function scenarioInboxActor(page, fixtures) {
  const secondSessionId = await createSessionIn(page, fixtures.primaryWorkspaceId, 'primary-repo')
  assert.notEqual(secondSessionId, fixtures.primarySessionId)
  await engageSession(page, '收件箱操作者复现')
  await ensurePanel(page)
  await ensureInboxVisible(page)
  const clear = page.getByTestId('cw-inbox-filter-clear')
  if (await clear.isVisible().catch(() => false)) {
    await clear.click()
    await clear.waitFor({ state: 'detached' })
  }
  const row = requestRow(page, BROWSER_REQUESTS.actor)
  await row.waitFor({ timeout: 15_000 })
  const responsePromise = waitForPost(page, PATH_INBOX_RESOLVE)
  await row.locator('[data-testid="cw-inbox-action"][data-action="allow"]').click()
  const response = await responsePromise
  const body = await response.json().catch(() => ({}))
  const code = body?.error?.code ?? ''
  assert.equal(response.status(), 403, 'the other session must be refused')
  assert.equal(code, 'inbox/not-member', 'the refusal names the actor rule')
  await row.locator('[data-testid="cw-inbox-receipt"][data-kind="error"]').waitFor({ timeout: 10_000 })
  assert.equal(await row.getAttribute('data-status'), 'pending', 'the card stays pending after the refusal')
  // Return to the master session before the next journey reads the panel.
  await page.locator(`[data-row-key="session:${fixtures.primarySessionId}"]`).click()
  await ensurePanel(page)
  await waitForOverview(page)
}

/** Run the inbox journeys. */
export async function runPanelInbox(page, fixtures) {
  await check('all four inbox request kinds are actionable from the master panel', () => scenarioInboxActions(page))
  await check('a failed inbox read paints only the inbox area and its retry recovers', () => scenarioInboxError(page))
  await check('a proposal note opens through the host route and keeps its failure receipt', () => scenarioNoteOpen(page))
  await check('an inbox card opened from another active session is refused with inbox/not-member', () => scenarioInboxActor(page, fixtures), 'inbox/not-member')
}
