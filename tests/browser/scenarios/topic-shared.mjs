/** Shared helpers for the superAgent-on topics, memory and activity journeys. */
import { ensurePlanPanel } from './plan-shared.mjs'

/** Open one panel-level tab and wait for its page container to become visible. */
export async function openPanelTab(page, tab) {
  const panel = page.getByTestId('cowork-panel')
  if (!(await panel.isVisible().catch(() => false))) await ensurePlanPanel(page)
  await page.getByTestId(`panel-tab-${tab}`).click()
  await page.getByTestId(`panel-body-${tab}`).waitFor({ state: 'visible', timeout: 15_000 })
}

/** Open the topics page and wait until the runtime list and inline inbox render. */
export async function openTopicsPage(page) {
  await openPanelTab(page, 'topics')
  await page.getByTestId('topic-list').waitFor({ timeout: 15_000 })
  await page.getByTestId('topics-inbox').waitFor({ timeout: 15_000 })
}

/** Open the project-memory page and wait for its sections. */
export async function openMemoryPage(page) {
  await openPanelTab(page, 'memory')
  await page.getByTestId('project-memory').waitFor({ timeout: 15_000 })
}

/** Open the activity page and wait for the loaded stream. */
export async function openActivityPage(page) {
  await openPanelTab(page, 'activity')
  await page.getByTestId('activity-stream').waitFor({ timeout: 15_000 })
}

/** Close any open dialog, switch back to the plan tab, and restore the DAG view. */
export async function backToPlan(page) {
  const dialog = page.getByTestId('run-params-dialog')
  if (await dialog.isVisible().catch(() => false)) await page.keyboard.press('Escape')
  await page.getByTestId('panel-tab-plan').click()
  await page.getByTestId('plan-views').waitFor({ timeout: 15_000 })
  // Later plan scenarios expect the default DAG view; a topic task jump switches to the list view.
  await page.getByTestId('plan-view-tab-dag').click()
  await page.getByTestId('plan-dag').waitFor({ timeout: 15_000 })
}
