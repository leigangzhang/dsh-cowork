/** Journey over archive and restore: H11 has no confirmation before archiving. */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import { BROWSER_TOPICS } from '../fixtures.mjs'
import { ensurePanel, runCardMenu, waitForOverview, PATH_REOPEN, PATH_RESOLVE } from './shared.mjs'

/** The seeded topic that still owns a reviewing work item. */
const ARCHIVE_TOPIC = BROWSER_TOPICS.archive

/** Watch the document for a confirmation or undo surface during the archive. */
async function watchForConfirmation(page) {
  await page.evaluate(() => {
    window.__cwConfirmationCount = 0
    const observer = new MutationObserver(() => {
      const pattern = '[role="dialog"], [role="alertdialog"], [data-testid*="confirm"], [data-testid*="undo"]'
      if (document.querySelector(pattern) !== null) window.__cwConfirmationCount += 1
    })
    observer.observe(document.body, { childList: true, subtree: true })
    window.__cwConfirmationObserver = observer
  })
}

/** Stop the observer and return how many confirmation surfaces appeared. */
async function confirmationCount(page) {
  return page.evaluate(() => {
    window.__cwConfirmationObserver?.disconnect()
    return window.__cwConfirmationCount ?? 0
  })
}

/**
 * H11 reproduction: one menu action archives a topic that still has a reviewing
 * work item, with no confirmation and no undo surface.
 *
 * The fixture's archive topic carries the same reviewing work item the seam test
 * seeds; the panel sends one resolve request and immediately moves the card to
 * the resolved group. The check passes while that is still true, so it turns
 * red when R4 adds a confirmation or undo.
 */
async function scenarioTopicArchive(page) {
  await ensurePanel(page)
  await waitForOverview(page)
  const card = page.locator(`.cw-card[data-topic-id="${ARCHIVE_TOPIC}"]`)
  await card.waitFor({ timeout: 10_000 })
  await watchForConfirmation(page)
  const response = await runCardMenu(page, ARCHIVE_TOPIC, PATH_RESOLVE)
  const dialogs = await confirmationCount(page)
  assert.equal(response.status(), 200)
  assert.equal(response.request().postDataJSON().topicId, ARCHIVE_TOPIC)
  await page.locator(`.cw-card[data-topic-id="${ARCHIVE_TOPIC}"][data-group="resolved"]`).waitFor({ timeout: 10_000 })
  await page.locator('.cw-receipt').filter({ hasText: /已归档/ }).waitFor({ timeout: 10_000 })
  assert.equal(dialogs, 0, 'the archive must not ask for confirmation or offer an undo')
}

/** The resolved card reopens from the same menu and returns to its active group. */
async function scenarioTopicRestore(page) {
  const response = await runCardMenu(page, ARCHIVE_TOPIC, PATH_REOPEN)
  assert.equal(response.status(), 200)
  assert.equal(response.request().postDataJSON().topicId, ARCHIVE_TOPIC)
  await page.locator(`.cw-card[data-topic-id="${ARCHIVE_TOPIC}"][data-group="running"]`).waitFor({ timeout: 10_000 })
  await page.locator('.cw-receipt').filter({ hasText: /已恢复/ }).waitFor({ timeout: 10_000 })
}

/** Run the archive and restore journeys in order. */
export async function runTopicArchive(page) {
  await check('archiving a topic with an unmerged work item runs without a confirmation', () => scenarioTopicArchive(page), 'no confirmation')
  await check('the resolved topic restores to its original group from the card menu', () => scenarioTopicRestore(page))
}
