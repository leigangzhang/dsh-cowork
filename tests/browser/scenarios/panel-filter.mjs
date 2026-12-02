/** Journey over the per-session topic filter and the inbox header that clears it. */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import { BROWSER_TOPICS } from '../fixtures.mjs'
import { ensureInboxVisible } from './shared.mjs'

/** Set the per-session topic filter and assert it is stored, before the reload. */
async function scenarioFilterSetup(page) {
  assert.equal(await page.getByTestId('cw-panel').getAttribute('data-width-mode'), 'narrow')
  const runningId = BROWSER_TOPICS.running
  const filter = page.locator(`.cw-card[data-topic-id="${runningId}"] [data-testid="cw-topic-filter"]`)
  await filter.click()
  assert.equal(await filter.getAttribute('aria-pressed'), 'true')
  const storage = await page.evaluate(() => Object.fromEntries(
    Object.keys(sessionStorage).filter(key => key.includes('cw.inbox.filter.')).map(key => [key, sessionStorage.getItem(key)]),
  ))
  assert.ok(Object.values(storage).some((value) => {
    try {
      return JSON.parse(value) === runningId
    } catch {
      return false
    }
  }), 'the topic filter is persisted in sessionStorage')

  await ensureInboxVisible(page)
  await page.getByTestId('cw-inbox-filter-clear').waitFor({ timeout: 10_000 })
  assert.match(await page.getByTestId('cw-inbox-filter-clear').innerText(), /浏览器运行主题/)
}

/** Run the filter journey; it must run last so the reload restores the stored value. */
export async function runPanelFilter(page) {
  await check('the topic filter persists in session storage before a reload', () => scenarioFilterSetup(page))
}
