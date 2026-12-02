/** Post-reload journeys: filter restore, work-item restore, workspace switch, empty project. */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import { BROWSER_ARTIFACT, BROWSER_TOPICS } from '../fixtures.mjs'
import {
  artifactCard,
  backToTopicTab,
  chainState,
  coworkTab,
  createSessionIn,
  engageSession,
  ensureInboxVisible,
  ensurePanel,
  ensureTopicList,
  openRail,
  openWorkItemTab,
  refreshCowork,
  waitForOverview,
} from './shared.mjs'

/**
 * Assert the stored filter survives a real reload.
 *
 * This opens the second coverage phase: the lane snapshots coverage before the
 * reload and union both phases, because Chromium only reports scripts that are
 * alive when collection stops. Keeping every pre-reload interaction in phase
 * one is what makes the union complete.
 */
async function scenarioFilterRestore(page) {
  const runningId = BROWSER_TOPICS.running
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('[data-composer-input][contenteditable="true"]').first().waitFor({ timeout: 30_000 })
  await ensurePanel(page)
  await ensureInboxVisible(page)
  await page.getByTestId('cw-inbox-filter-clear').waitFor({ timeout: 10_000 })
  assert.match(await page.getByTestId('cw-inbox-filter-clear').innerText(), /浏览器运行主题/)
  const restoredStorage = await page.evaluate((topicId) => Object.values(sessionStorage).some((value) => {
    try {
      return JSON.parse(value) === topicId
    } catch {
      return false
    }
  }), runningId)
  assert.equal(restoredStorage, true, 'the reload restores the stored filter entry')

  // Toggling the active topic filter off drops the stored selection, and the
  // inbox clear button drops it from the inbox header.
  await ensureTopicList(page)
  const restored = page.locator(`.cw-card[data-topic-id="${runningId}"] [data-testid="cw-topic-filter"]`)
  const clear = page.getByTestId('cw-inbox-filter-clear')
  assert.equal(await restored.getAttribute('aria-pressed'), 'true', 'the reloaded panel restores the active filter')
  await restored.click()
  assert.equal(await restored.getAttribute('aria-pressed'), 'false')
  await ensureInboxVisible(page)
  await clear.waitFor({ state: 'detached' })
  await ensureTopicList(page)
  await restored.click()
  await ensureInboxVisible(page)
  await clear.waitFor({ timeout: 10_000 })
  await clear.click()
  await clear.waitFor({ state: 'detached' })
  await ensureTopicList(page)
  assert.equal(await restored.getAttribute('aria-pressed'), 'false')
}

/** Switch to a Session created through the real workspace action. */
async function scenarioSessionSwitch(page, fixtures) {
  await ensureTopicList(page)
  const primaryFilter = page.locator(`.cw-card[data-topic-id="${BROWSER_TOPICS.running}"] [data-testid="cw-topic-filter"]`)
  if ((await primaryFilter.getAttribute('aria-pressed')) !== 'true') await primaryFilter.click()

  // Open a work item first: the plugin tab is registered globally, and the
  // switch below proves it survives without leaking into the new Session.
  await page.locator('[data-testid="cw-tab"][data-tab="work-items"]').click()
  const workCard = page.locator(`[data-testid="cwi-card"][data-artifact-id="${BROWSER_ARTIFACT}"]`)
  await workCard.waitFor({ timeout: 15_000 })
  await workCard.click()
  await page.getByTestId('cwi-viewer').waitFor({ timeout: 15_000 })

  const selectedSessionId = await createSessionIn(page, fixtures.secondaryWorkspaceId, 'secondary-repo')
  // Start the new Session before seeding its project: a blank Session has no
  // conversation view for the panel to bind to, and the real user reaches the
  // workspace by sending the first message.
  await engageSession(page, '第二个浏览器会话开始')
  const secondary = await fixtures.prepareSecondarySession(selectedSessionId)

  // The viewer is not on screen in the new Session, but the open context
  // survives for the return below (the design keeps one open work item per
  // browser tab).
  await page.getByTestId('cwi-viewer').waitFor({ state: 'detached', timeout: 15_000 })
  await ensurePanel(page)
  // The new session may have read the panel before the fixture landed, and a
  // sidebar selection race can leave the panel bound to the previous Session.
  // Select the row explicitly and refresh once, then wait for the seeded
  // project's name in the DOM: that is the external state the journey claims.
  const sessionRow = page.locator(`[data-row-key="session:${selectedSessionId}"]`)
  await sessionRow.waitFor({ timeout: 20_000 })
  await sessionRow.click()
  await ensurePanel(page)
  await refreshCowork(page)
  await page.getByText('第二个浏览器会话', { exact: true }).waitFor({ timeout: 30_000 })
  assert.equal(await page.getByText('浏览器运行主题', { exact: true }).count(), 0)

  const secondaryFilter = page.locator(
    `.cw-card[data-topic-id="${secondary.topic.topicId}"] [data-testid="cw-topic-filter"]`,
  )
  await secondaryFilter.click()
  assert.equal(await secondaryFilter.getAttribute('aria-pressed'), 'true')
  await ensureInboxVisible(page)
  const clear = page.getByTestId('cw-inbox-filter-clear')
  await clear.waitFor({ timeout: 10_000 })
  assert.match(await clear.innerText(), /第二个浏览器会话/)

  // The card's topic is the session already selected, so opening it exercises
  // the real navigation path without leaving the app on a session that the
  // host does not know.
  // A different project has its own index but no work items: the rail shows
  // the empty surface, not the previous project's card.
  await page.locator('[data-testid="cw-tab"][data-tab="work-items"]').click()
  await page.getByTestId('cwi-list-empty').waitFor({ timeout: 15_000 })
  assert.equal(await page.getByTestId('cwi-card').count(), 0)
  await page.locator('[data-testid="cw-tab"][data-tab="topics"]').click()
  await waitForOverview(page)

  await ensureTopicList(page)
  await page.locator(`.cw-card[data-topic-id="${secondary.topic.topicId}"] .cw-card-open`).click()
  await page.locator('.cw-receipt[data-kind="ok"]').filter({ hasText: '已切换到主题' }).waitFor({ timeout: 10_000 })

  // The selected session is a topic whose master is a different real session,
  // so the header renders the breadcrumb and it navigates back to the master.
  const breadcrumb = page.getByRole('button', { name: /返回 master/ })
  await breadcrumb.waitFor({ timeout: 10_000 })
  assert.equal(await breadcrumb.isEnabled(), true)
  await breadcrumb.click()
  await waitForOverview(page)
  await ensureTopicList(page)
  await page.getByText('浏览器运行主题', { exact: true }).waitFor({ timeout: 15_000 })
  assert.equal(await page.locator('.cw-breadcrumb').count(), 0, 'the master session has no breadcrumb')
}

/**
 * After the single reload: the work item, its comment, and its resolved flag
 * all come back from the host, not from browser memory.
 */
async function scenarioWorkItemRestore(page) {
  // T7: the open state is in memory only; after the reload no view is registered.
  assert.equal(await coworkTab(page).count(), 0, 'a reload leaves no open work item')
  const list = await openWorkItemTab(page)
  const card = await artifactCard(page)
  // Read the rail before opening the viewer: selecting the main panel may
  // unmount the session-scoped tab body.
  assert.match(await list.innerText(), /浏览器交付物/)
  await card.click()
  await openRail(page)
  await page.getByTestId('cwi-resolved-line').waitFor({ timeout: 10_000 })
  await page.getByTestId('cwi-resolved-line').click()
  const thread = page.locator(`[data-testid="cwi-thread"][data-thread-id="${chainState.threadId}"]`)
  await thread.waitFor({ timeout: 10_000 })
  assert.equal(await thread.getAttribute('data-resolved'), 'true')
  await page.getByTestId('cwi-back').click()
  await backToTopicTab(page)
}

/** A session with no Cowork project renders the empty surface, not an error. */
async function scenarioEmptyProject(page, fixtures) {
  await createSessionIn(page, fixtures.emptyWorkspaceId, 'empty-repo')
  await ensurePanel(page)
  await refreshCowork(page)
  const notice = page.locator('.cw-notice[data-notice]').filter({ hasText: /这个仓库还没有 Cowork 项目|这个项目还没有主题/ })
  await notice.waitFor({ timeout: 20_000 })
  assert.equal(await page.locator('.cw-group').count(), 0)
  // The work-item tab has no project to read: it reports the failure and a
  // retry instead of showing an empty list that pretends there are no items.
  await page.locator('[data-testid="cw-tab"][data-tab="work-items"]').click()
  await page.getByTestId('cwi-list-error').waitFor({ timeout: 15_000 })
  await page.locator('[data-testid="cw-tab"][data-tab="topics"]').click()
}

/**
 * Run the post-reload journeys.
 *
 * The order is the original lane order: the filter and work-item restores read
 * state written before the reload, and the workspace switch runs after them so
 * the returned master is still the primary Session.
 */
export async function runPanelRecovery(page, fixtures) {
  await check('the stored topic filter survives a real page reload', () => scenarioFilterRestore(page))
  await check('the work item, its comment, and its resolved flag come back after a reload', () => scenarioWorkItemRestore(page))
  await check('switching workspaces shows the other project and its master breadcrumb', () => scenarioSessionSwitch(page, fixtures))
  await check('a session without a Cowork project renders the empty surface instead of an error', () => scenarioEmptyProject(page, fixtures))
}
