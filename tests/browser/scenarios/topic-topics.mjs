/** superAgent-on host: the topics page groups runtime topics and filters the inline inbox. */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import { backToPlan, openTopicsPage } from './topic-shared.mjs'

async function scenarioGroupedTopics(page) {
  await openTopicsPage(page)
  for (const group of ['blocked', 'running', 'idle', 'resolved']) {
    await page.getByTestId(`topic-group-${group}`).waitFor({ timeout: 10_000 })
  }
  assert.match(await page.getByTestId('topic-row-topic-browser-1').innerText(), /统一收件箱/)
  assert.equal(await page.getByTestId('topic-task-topic-browser-1').innerText(), 'T1')
  assert.equal(await page.getByTestId('topic-state-topic-browser-1').innerText(), '待审核')
  assert.match(await page.getByTestId('topic-row-topic-browser-3').innerText(), /运行中的任务/)
  assert.equal(await page.getByTestId('topic-task-topic-browser-3').innerText(), 'T6')
  assert.equal(await page.getByTestId('topic-row-topic-browser-4').count(), 0)
  await page.getByTestId('topic-group-done-toggle').click()
  assert.match(await page.getByTestId('topic-row-topic-browser-4').innerText(), /列表视图/)
  assert.match(await page.getByTestId('topic-row-topic-browser-idle').innerText(), /空闲主题/)
  assert.equal(await page.getByTestId('topic-filter-topic-browser-idle').count(), 0)
  assert.equal(await page.getByTestId('panel-tab-inbox').count(), 0)
  assert.equal(await page.locator('.cw-tabs').count(), 0)
  assert.equal(await page.getByTestId('cw-panel').count(), 0)
  assert.deepEqual(await page.locator('.cwl-panel-tab').allInnerTexts(), ['计划', '主题', '工作项', '项目记忆', '活动'])
  await page.getByTestId('topic-row-topic-browser-1').click()
  await page.getByTestId('topics-feedback').waitFor({ timeout: 10_000 })
  assert.match(await page.getByTestId('topics-feedback').innerText(), /已切换到主题「统一收件箱」/)
  await backToPlan(page)
}

async function scenarioTopicFilterAndJump(page) {
  await openTopicsPage(page)
  await page.getByTestId('topic-filter-topic-browser-1').click()
  await page.getByTestId('topics-inbox-filter').waitFor({ timeout: 5_000 })
  assert.equal(await page.getByTestId('topics-inbox-filter').innerText(), '只看「统一收件箱」')
  await page.getByTestId('topics-inbox-card-I-plan-blocker').waitFor({ timeout: 5_000 })
  assert.equal(await page.getByTestId('topics-inbox-card-I-plan-alert').count(), 0)
  assert.match(await page.getByTestId('topics-inbox').innerText(), /收件箱 · 统一收件箱/)
  await page.getByTestId('topics-inbox-clear-filter').click()
  await page.getByTestId('topics-inbox-card-I-plan-alert').waitFor({ timeout: 5_000 })

  await page.getByTestId('topic-row-topic-browser-3').click()
  await page.getByTestId('panel-body-plan').waitFor({ state: 'visible', timeout: 10_000 })
  await page.getByTestId('plan-view-tab-list').click()
  await page.getByTestId('plan-list-detail-T6').waitFor({ timeout: 10_000 })
  await backToPlan(page)

  await openTopicsPage(page)
  await page.getByTestId('topic-more-topic-browser-1').click()
  await page.getByRole('menu').waitFor({ timeout: 5_000 })
  await page.getByRole('menu').getByRole('menuitem', { name: '只看此主题的收件箱' }).click()
  await page.getByTestId('topics-inbox-filter').waitFor({ timeout: 5_000 })
  await page.getByTestId('topic-more-topic-browser-1').click()
  await page.getByRole('menu').getByRole('menuitem', { name: '清除收件箱筛选' }).click()
  await page.getByTestId('topics-inbox-filter').waitFor({ state: 'detached', timeout: 5_000 })
  await page.getByTestId('topic-more-topic-browser-1').click()
  await page.getByRole('menu').getByRole('menuitem', { name: '在计划中查看 T1' }).click()
  await page.getByTestId('panel-body-plan').waitFor({ state: 'visible', timeout: 10_000 })
  await page.getByTestId('plan-view-tab-list').click()
  await page.getByTestId('plan-list-detail-T1').waitFor({ timeout: 10_000 })
  await backToPlan(page)
}

export async function runTopicTopics(page) {
  await check('topics page groups runtime topics without legacy panel or inbox surfaces', () => scenarioGroupedTopics(page))
  await check('the funnel filters the inline inbox and a task row focuses the plan task', () => scenarioTopicFilterAndJump(page))
}
