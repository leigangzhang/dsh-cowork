/** Journeys over the topic overview: grouping, menu focus, archive rollback, and retries. */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import { BROWSER_TOPICS } from '../fixtures.mjs'
import {
  ensurePanel,
  ensureTopicList,
  refreshCowork,
  runCardMenu,
  waitForOverview,
  waitForPost,
  PATH_OVERVIEW,
  PATH_REOPEN,
  PATH_RESOLVE,
} from './shared.mjs'

/** Assert the core four-group panel, menu focus, optimistic writes and rollback. */
async function scenarioTopicGroups(page) {
  const panel = await ensurePanel(page)
  await waitForOverview(page)
  assert.equal(await panel.getAttribute('data-width-mode'), 'wide')
  assert.deepEqual(
    await page.locator('.cw-group').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-group'))),
    ['blocked', 'running', 'idle', 'resolved'],
  )
  assert.equal(await page.locator('.cw-group[data-group="resolved"] .cw-card').count(), 0)

  const blocked = page.locator(`.cw-card[data-topic-id="${BROWSER_TOPICS.blocked}"]`)
  await blocked.waitFor()
  const blockedMore = blocked.locator('.cw-card-more')
  await blockedMore.click()
  const blockedMenu = blocked.locator('.cw-card-menu')
  await blockedMenu.waitFor()
  // The topic menu has one state action, so Arrow/Home/End have no sibling to
  // move to; the observable contract here is initial focus, Escape and Tab.
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('role')), 'menuitem')
  await page.keyboard.press('Escape')
  await blockedMenu.waitFor({ state: 'detached' })
  assert.equal(await blockedMore.evaluate(node => document.activeElement === node), true, 'Escape returns focus to the menu trigger')

  await blockedMore.click()
  await blockedMenu.waitFor()
  await page.keyboard.press('Tab')
  await blockedMenu.waitFor({ state: 'detached' })

  // A pointer outside the menu closes it without returning focus; the single
  // item keeps focus under every arrow, Home and End key.
  await blockedMore.click()
  await blockedMenu.waitFor()
  await page.locator('.cw-header').click({ position: { x: 4, y: 4 } })
  await blockedMenu.waitFor({ state: 'detached' })
  assert.equal(
    await blockedMore.evaluate(node => document.activeElement === node),
    false,
    'a pointer outside closes the menu without stealing focus back',
  )
  await blockedMore.click()
  await blockedMenu.waitFor()
  for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End']) {
    await page.keyboard.press(key)
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('role')),
      'menuitem',
      `${key} keeps focus on the only menu item`,
    )
  }
  await page.keyboard.press('Escape')
  await blockedMenu.waitFor({ state: 'detached' })

  const runningId = BROWSER_TOPICS.running
  const archiveResponse = await runCardMenu(page, runningId, PATH_RESOLVE)
  assert.equal(archiveResponse.status(), 200)
  assert.equal(archiveResponse.request().postDataJSON().topicId, runningId)
  await page.locator(`.cw-card[data-topic-id="${runningId}"][data-group="resolved"]`).waitFor({ timeout: 10_000 })
  assert.match(await page.locator('.cw-receipt').innerText(), /已归档/)
  assert.equal(
    await page.locator('.cw-group[data-group="resolved"] .cw-group-toggle').evaluate(node => document.activeElement === node),
    true,
    'archiving opens the resolved group and parks focus on its toggle',
  )

  const restoreResponse = await runCardMenu(page, runningId, PATH_REOPEN)
  assert.equal(restoreResponse.status(), 200)
  assert.equal(restoreResponse.request().postDataJSON().topicId, runningId)
  await page.locator(`.cw-card[data-topic-id="${runningId}"][data-group="running"]`).waitFor({ timeout: 10_000 })
  assert.match(await page.locator('.cw-receipt').innerText(), /已恢复/)

  const idleId = BROWSER_TOPICS.idle
  let failNext = true
  await page.route(`**${PATH_RESOLVE}`, async (route) => {
    if (!failNext) {
      await route.continue()
      return
    }
    failNext = false
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: { code: 'internal', message: 'fixture boom' } }),
    })
  })
  const failed = await runCardMenu(page, idleId, PATH_RESOLVE)
  assert.equal(failed.status(), 500)
  await page.locator('.cw-receipt[data-kind="failed"]').filter({ hasText: 'fixture boom' }).waitFor({ timeout: 10_000 })
  await page.locator(`.cw-card[data-topic-id="${idleId}"][data-group="idle"]`).waitFor({ timeout: 10_000 })
  await page.unroute(`**${PATH_RESOLVE}`)

  // A failed restore rolls the resolved card back and keeps a failed receipt.
  let failRestore = true
  await page.route(`**${PATH_REOPEN}`, async (route) => {
    if (!failRestore) {
      await route.continue()
      return
    }
    failRestore = false
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: { code: 'internal', message: 'reopen fixture boom' } }),
    })
  })
  const resolvedId = BROWSER_TOPICS.resolved
  const failedRestore = await runCardMenu(page, resolvedId, PATH_REOPEN)
  assert.equal(failedRestore.status(), 500)
  await page.locator('.cw-receipt[data-kind="failed"]').filter({ hasText: 'reopen fixture boom' }).waitFor({ timeout: 10_000 })
  await page.locator(`.cw-card[data-topic-id="${resolvedId}"][data-group="resolved"]`).waitFor({ timeout: 10_000 })
  await page.unroute(`**${PATH_REOPEN}`)
  return { runningId }
}

/** The overview error surface retries into the normal four-group list. */
async function scenarioOverviewRetry(page) {
  await ensurePanel(page)
  await ensureTopicList(page)
  let failed = false
  await page.route(`**${PATH_OVERVIEW}*`, async (route) => {
    if (failed) {
      await route.continue()
      return
    }
    failed = true
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: { code: 'internal', message: 'overview fixture boom' } }),
    })
  })
  await refreshCowork(page)
  const alert = page.getByRole('alert').filter({ hasText: '读取 Cowork 项目失败' })
  await alert.waitFor({ timeout: 10_000 })
  await alert.getByRole('button', { name: '重试' }).click()
  await page.locator('.cw-group').first().waitFor({ timeout: 10_000 })
  await page.unroute(`**${PATH_OVERVIEW}*`)
}

/** The two placeholder tabs render their names and return to the topic tab. */
async function scenarioPanelTabs(page) {
  await ensurePanel(page)
  await page.locator('[data-testid="cw-tab"][data-tab="activity"]').click()
  const placeholder = page.getByTestId('cw-tab-placeholder')
  await placeholder.waitFor({ timeout: 10_000 })
  assert.match(await placeholder.innerText(), /活动记录/)
  await page.locator('[data-testid="cw-tab"][data-tab="memory"]').click()
  assert.match(await page.getByTestId('cw-tab-placeholder').innerText(), /项目记忆/)
  await page.locator('[data-testid="cw-tab"][data-tab="topics"]').click()
  await waitForOverview(page)
}

/** Run the topic-overview journeys. */
export async function runPanelTopic(page) {
  await check('the topic overview groups topics and its menu, archive, restore, and rollback behave', () => scenarioTopicGroups(page))
  await check('the overview error surface retries into the full topic list', () => scenarioOverviewRetry(page))
  await check('the activity and memory tabs render their placeholder surfaces', () => scenarioPanelTabs(page))
}
