/** superAgent-on host: the plan page renders the three views, observe bar, details and inbox entries. */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import { BROWSER_PLAN, assertNoLegacyPanelSurface, ensurePlanPanel, waitForPlanViews } from './plan-shared.mjs'


/** The plan inbox links now switch the shell to the topics tab; return to the plan views. */
async function expectInboxNavigation(page, cardId) {
  await page.getByTestId('panel-tab-topics').waitFor({ timeout: 10_000 })
  await page.getByTestId('topics-inbox').waitFor({ timeout: 15_000 })
  if (cardId !== undefined) await page.getByTestId(`topics-inbox-card-${cardId}`).waitFor({ timeout: 15_000 })
  await page.getByTestId('panel-tab-plan').click()
  await page.getByTestId('plan-views').waitFor({ timeout: 15_000 })
}

async function waitForDagIdle(page) {
  await page.locator('[data-testid="dag-summary"], [data-testid="dag-detail-empty"]').first().waitFor({ timeout: 10_000 })
}

/** An open-document entry switches to 工作项 and shows the document of the selected task. */
async function expectOpenedDocument(page, path, crumb = null) {
  await page.getByTestId('document-tab').waitFor({ timeout: 15_000 })
  assert.equal(await page.getByTestId('panel-tab-documents').getAttribute('aria-selected'), 'true')
  assert.equal(await page.getByTestId('document-path').innerText(), path)
  if (crumb !== null) assert.match(await page.getByTestId('document-crumb').innerText(), crumb)
}

/** Leave the 工作项 tab and wait for the plan view the caller had open. */
async function backToPlanView(page, viewTestId) {
  await page.getByTestId('panel-tab-plan').click()
  await page.getByTestId(viewTestId).waitFor({ timeout: 15_000 })
}

async function scenarioDagAndObserve(page) {
  await waitForPlanViews(page)
  assert.equal(await page.getByTestId('plan-view-tab-dag').getAttribute('aria-selected'), 'true')
  for (const id of ['T1', 'T2', 'T3', 'T4']) {
    await page.getByTestId(`dag-node-${id}`).waitFor({ timeout: 10_000 })
  }
  assert.match(await page.getByTestId('plan-views').innerText(), new RegExp(BROWSER_PLAN.goal))
  assert.match(await page.getByTestId('observe-done').innerText(), /1 \/ 6/)
  assert.match(await page.getByTestId('observe-attention').innerText(), /2/)
  await page.getByTestId('obs-tile-concurrency').waitFor()
  await page.getByTestId('obs-tile-tokens').waitFor()
  const rotation = page.getByTestId('obs-tile-rotation')
  await rotation.getByText('fixture-observe-topic', { exact: true }).waitFor()
  assert.match(await rotation.innerText(), /75%/)
  await page.getByTestId('obs-tile-health').waitFor()
  await assertNoLegacyPanelSurface(page)

  // Critical path toggle, zoom controls, and selection details.
  await page.getByTestId('dag-critical-toggle').click()
  assert.equal(await page.getByTestId('dag-critical-toggle').getAttribute('aria-pressed'), 'false')
  await page.getByTestId('dag-critical-toggle').click()
  const zoom = await page.getByTestId('dag-zoom-pct').innerText()
  await page.getByTestId('dag-zoom-in').click()
  await page.getByTestId('dag-zoom-out').click()
  await page.getByTestId('dag-zoom-fit').click()
  assert.equal(await page.getByTestId('dag-zoom-pct').innerText(), zoom)

  await page.getByTestId('dag-node-T1').click()
  await page.getByTestId('dag-detail').waitFor()
  assert.match(await page.getByTestId('dag-detail').innerText(), /T1/)
  await page.getByTestId('dag-open-inbox').click()
  await expectInboxNavigation(page, BROWSER_PLAN.blockerInbox)

  await page.getByTestId('dag-node-T2').click()
  await page.getByTestId('dag-detail').waitFor()
  await page.locator('.cwl-dag-dep-chip').first().click()
  await page.getByTestId('dag-detail').waitFor()
  assert.match(await page.getByTestId('dag-detail').innerText(), /T1/)
  await page.getByTestId('dag-node-T4').click()
  await page.getByTestId('dag-detail').waitFor()
  assert.match(await page.getByTestId('dag-detail').innerText(), /T4/)
  await page.getByTestId('dag-open-document').click()
  await expectOpenedDocument(page, 'docs/p2-board.md', /列表视图 T4/)
  await backToPlanView(page, 'plan-views')
  await page.getByTestId('dag-detail-close').click()
  await waitForDagIdle(page)
  await page.getByTestId('dag-node-T1').click()
  await page.getByTestId('dag-detail').waitFor()
  await page.getByTestId('plan-dag').evaluate((element) => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  await waitForDagIdle(page)
}

async function scenarioListView(page) {
  await page.getByTestId('plan-view-tab-list').click()
  await page.getByTestId('plan-list').waitFor()
  assert.equal(await page.getByTestId('plan-list-count-all').innerText(), '6')
  assert.equal(await page.getByTestId('plan-list-count-active').innerText(), '1')
  assert.equal(await page.getByTestId('plan-list-count-review').innerText(), '1')
  assert.equal(await page.getByTestId('plan-list-count-attention').innerText(), '1')
  assert.equal(await page.getByTestId('plan-list-count-waiting').innerText(), '1')
  assert.equal(await page.getByTestId('plan-list-count-done').innerText(), '1')

  const search = page.getByTestId('plan-list-search')
  await search.fill('截图基线')
  await page.getByTestId('plan-list-task-T2').waitFor()
  assert.equal(await page.getByTestId('plan-list-task-T1').count(), 0)
  await search.fill('')
  await page.getByTestId('plan-list-task-T1').waitFor()

  for (const [filter, visible] of [['review', 'T1'], ['attention', 'T3'], ['done', 'T4'], ['waiting', 'T2'], ['active', 'T6'], ['all', 'T1']]) {
    await page.getByTestId(`plan-list-filter-${filter}`).click()
    await page.getByTestId(`plan-list-task-${visible}`).waitFor()
    assert.equal(await page.getByTestId(`plan-list-task-${visible}`).count(), 1)
  }
  await page.getByTestId('plan-list-search').fill('没有这个任务')
  await page.getByTestId('plan-list-filter-empty').waitFor()
  await page.getByTestId('plan-list-search').fill('')
  await page.getByTestId('plan-list-filter-critical').click()
  await page.getByTestId('plan-list-filter-critical').click()

  await page.getByTestId('plan-list-sort-taskId').click()
  await page.getByTestId('plan-list-sort-taskId').click()
  await page.getByTestId('plan-list-sort-status').click()
  await page.getByTestId('plan-list-sort-status').click()
  await page.getByTestId('plan-list-sort-active').click()
  await page.getByTestId('plan-list-sort-active').click()

  await page.getByTestId('plan-list-expand-T4').click()
  await page.getByTestId('plan-list-detail-T4').waitFor()
  await page.getByTestId('plan-list-expand-T4').click()
  await page.getByTestId('plan-open-inbox-T1').click()
  await expectInboxNavigation(page, BROWSER_PLAN.blockerInbox)
  await page.getByTestId('plan-list').waitFor()
  await page.getByTestId('plan-open-document-T4').click()
  await expectOpenedDocument(page, 'docs/p2-board.md', /列表视图 T4/)
  await backToPlanView(page, 'plan-list')
  await page.getByTestId('plan-list-group-mode').click()
  await page.getByTestId('plan-list-flat').waitFor()
  await page.getByTestId('plan-list-group-mode').click()
  await page.getByTestId('plan-list-group-toggle-F-inbox').click()
  assert.equal(await page.getByTestId('plan-list-task-T1').count(), 0)
  await page.getByTestId('plan-list-group-toggle-F-inbox').click()
  await page.getByTestId('plan-list-task-T1').waitFor()
}

async function scenarioGanttView(page) {
  await page.getByTestId('plan-view-tab-gantt').click()
  await page.getByTestId('plan-gantt').waitFor()
  for (const id of ['T1', 'T2', 'T3', 'T4', 'T6']) {
    await page.getByTestId(`gantt-bar-${id}`).waitFor()
  }
  await page.getByTestId('gantt-now').waitFor()
  await page.getByTestId('gantt-eta').waitFor()
  await page.getByTestId('gantt-legend').waitFor()
  await page.getByTestId('gantt-bar-T1').hover()
  if (await page.getByTestId('gantt-scale-day').isEnabled()) await page.getByTestId('gantt-scale-day').click()
  await page.getByTestId('gantt-scale-hour').click()
  await page.getByTestId('gantt-fit').click()
  await page.getByTestId('gantt-fit').click()
  await page.getByTestId('gantt-note-T1').click()
  await expectInboxNavigation(page, BROWSER_PLAN.blockerInbox)
  await page.getByTestId('plan-view-tab-dag').click()
  await page.getByTestId('plan-dag').waitFor()
  await page.getByTestId('plan-view-tab-list').click()
  await page.getByTestId('plan-list').waitFor()
  await page.getByTestId('plan-view-tab-dag').click()
  await page.getByTestId('plan-dag').waitFor()
}

async function scenarioOverview(page) {
  await page.getByTestId('plan-view-tab-dag').click()
  await page.waitForFunction(() => document.querySelector('[data-testid="plan-views"]')?.getAttribute('data-overview') === 'true', null, { timeout: 5_000 })
  await page.getByTestId('dag-summary').waitFor({ timeout: 5_000 })
  await page.getByTestId('dag-open-session').click()
  await expectInboxNavigation(page)
  await page.getByTestId('dag-open-document').click()
  await expectOpenedDocument(page, 'docs/p6-runtime-flow.mmd')
  await backToPlanView(page, 'plan-views')
  await page.getByTestId('dag-node-T8').click()
  await page.getByTestId('dag-detail').waitFor()
  await page.getByTestId('dag-detail-close').click()
}

export async function runPlanPanel(page) {
  await check('superAgent on renders the plan page with three views and no legacy inbox or topic bar', async () => {
    await scenarioDagAndObserve(page)
    await scenarioListView(page)
    await scenarioGanttView(page)
    await ensurePlanPanel(page)
  })
  await check('the compact overview width renders the DAG summary and keeps detail selection', () => scenarioOverview(page))
}
