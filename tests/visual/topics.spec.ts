/**
 * Topics page (migrated from the lab `topics.spec.ts` expectations): one row
 * per topic with its current task, state chip and context meter; the runtime
 * group order is blocked / running / queued / idle / resolved; the funnel only
 * filters the inline inbox; clicking a row opens its session or jumps to the
 * plan task.
 */
import { expect, test, type Page } from '@playwright/test'

const NOW = new Date('2026-12-05T09:16:00.000Z')
const VIEWPORTS = {
  wide: { width: 1440, height: 900, sidebar: '&sidebar=wide' },
  narrow: { width: 1024, height: 720, sidebar: '' },
} as const
type Size = keyof typeof VIEWPORTS

async function openTopics(
  page: Page,
  options: { readonly theme?: 'light' | 'dark'; readonly size?: Size; readonly session?: string } = {},
): Promise<void> {
  const { theme = 'light', size = 'narrow', session = 'session-visual-app-topics' } = options
  await page.setViewportSize(VIEWPORTS[size])
  await page.clock.setFixedTime(NOW)
  await page.goto(`/?theme=${theme}&session=${session}${VIEWPORTS[size].sidebar}`)
  await expect(page.getByTestId('cowork-panel')).toBeVisible()
  await page.getByTestId('panel-tab-topics').click()
  await expect(page.getByTestId('topic-list')).toBeVisible()
  await expect(page.getByTestId('topics-inbox')).toBeVisible()
}

test('面板五标签：计划为默认，主题/工作项/项目记忆/活动按需挂载并保留已加载状态', async ({ page }) => {
  await page.clock.setFixedTime(NOW)
  await page.goto('/?session=session-visual-app-tabs')
  await expect(page.getByTestId('cowork-panel')).toBeVisible()
  await expect(page.getByTestId('panel-tab-plan')).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.cwl-panel-tab')).toHaveText(['计划', '主题', '工作项', '项目记忆', '活动'])
  await expect(page.getByTestId('panel-body-plan')).toBeVisible()
  await expect(page.getByTestId('panel-body-topics')).toHaveCount(0)

  await page.getByTestId('panel-tab-topics').click()
  await expect(page.getByTestId('panel-tab-topics')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('panel-body-topics')).toBeVisible()
  await page.getByTestId('panel-tab-memory').click()
  await expect(page.getByTestId('project-memory')).toBeVisible()
  await expect(page.getByTestId('panel-body-topics')).toBeHidden()
  await page.getByTestId('panel-tab-topics').click()
  await expect(page.getByTestId('panel-body-topics')).toBeVisible()
  await expect(page.getByTestId('topic-list')).toBeVisible()
  await page.getByTestId('panel-tab-activity').click()
  await expect(page.getByTestId('activity-stream')).toHaveAttribute('data-loaded', 'true')
})

test('主题页按运行时分分组，行显示任务号、状态与上下文用量，已解决默认折叠', async ({ page }) => {
  await openTopics(page)
  await expect(page.getByTestId('panel-tab-plan')).toHaveAttribute('aria-selected', 'false')
  await expect(page.getByTestId('panel-tab-topics')).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.cwl-topics-live-count')).toHaveText('4')

  const order = await page.locator('.cwl-topic-grp-wrap').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-testid')))
  expect(order).toEqual(['topic-group-blocked', 'topic-group-running', 'topic-group-queued', 'topic-group-idle', 'topic-group-resolved'])
  await expect(page.getByTestId('topic-group-blocked').locator('.cwl-topic-grp')).toHaveText('阻塞')
  await expect(page.getByTestId('topic-group-running').locator('.cwl-topic-grp')).toHaveText('运行中')
  await expect(page.getByTestId('topic-group-queued').locator('.cwl-topic-grp')).toHaveText('排队')
  await expect(page.getByTestId('topic-group-idle').locator('.cwl-topic-grp')).toHaveText('空闲')
  await expect(page.getByTestId('topic-group-done-toggle')).toContainText('已解决')

  await expect(page.getByTestId('topic-row-topic-3')).toContainText('实时推送')
  await expect(page.getByTestId('topic-task-topic-3')).toHaveText('T3')
  await expect(page.getByTestId('topic-state-topic-3')).toHaveText('待审核')
  await expect(page.getByTestId('topic-state-topic-3')).toHaveAttribute('data-tone', 'danger')
  await expect(page.getByTestId('topic-row-topic-3').getByLabel('上下文用量 9%')).toHaveCount(1)

  await expect(page.getByTestId('topic-row-topic-1')).toContainText('统一收件箱')
  await expect(page.getByTestId('topic-task-topic-1')).toHaveText('T1')
  await expect(page.getByTestId('topic-row-topic-1')).toContainText('收件箱统一来源')
  await expect(page.getByTestId('topic-row-topic-1').getByLabel('上下文用量 19%')).toHaveCount(1)

  await expect(page.getByTestId('topic-task-topic-2')).toHaveText('T2')
  await expect(page.getByTestId('topic-row-topic-2')).toContainText('等 T1 合并后由调度器开工，会话尚未创建')
  await expect(page.getByTestId('topic-filter-topic-2')).toHaveCount(0)

  await expect(page.getByTestId('topic-task-topic-4')).toHaveText('T4')
  await expect(page.getByTestId('topic-row-topic-4')).toContainText('续 1')
  await expect(page.getByTestId('topic-row-topic-4')).toContainText('列表视图完成')
  await expect(page.getByTestId('topic-row-topic-4').getByLabel('上下文用量 14%')).toHaveCount(1)

  await expect(page.getByTestId('topic-row-topic-5')).toHaveCount(0)
  await page.getByTestId('topic-group-done-toggle').click()
  await expect(page.getByTestId('topic-row-topic-5')).toContainText('旧收件箱清理')
  await expect(page.getByTestId('topic-group-done-toggle')).toHaveAttribute('aria-expanded', 'true')
  await page.getByTestId('topic-group-done-toggle').click()
  await expect(page.getByTestId('topic-row-topic-5')).toHaveCount(0)
})

test('主题页：漏斗只筛单个主题的收件箱，不打开会话', async ({ page }) => {
  await openTopics(page, { session: 'session-visual-app-topic-filter' })
  await page.getByTestId('topic-filter-topic-1').click()
  await expect(page.getByTestId('topic-filter-topic-1')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('topic-row-topic-1')).toHaveAttribute('data-selected', 'true')
  await expect(page.getByTestId('panel-tab-topics')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('topics-inbox-filter')).toHaveText('只看「统一收件箱」')
  await expect(page.getByTestId('topics-inbox')).toContainText('收件箱 · 统一收件箱')
  await expect(page.getByTestId('topics-inbox')).toContainText('2 项 · 按时间从新到旧')
  await expect(page.getByTestId('topics-inbox-card-I-approval')).toBeVisible()
  await expect(page.getByTestId('topics-inbox-card-I-blocker')).toBeVisible()
  await expect(page.getByTestId('topics-inbox-card-I-question')).toHaveCount(0)
  await expect(page.getByTestId('topics-inbox-notification-21')).toBeVisible()
  await expect(page.getByTestId('topics-inbox-notification-20')).toHaveCount(0)
  await expect(page.getByTestId('topics-inbox-done-I-done-answer')).toBeVisible()
  await expect(page.getByTestId('topics-inbox-done-I-done-question')).toHaveCount(0)
  await expect(page.locator('.cwl-topics-quiet')).toContainText('分配 · 开工')

  await page.getByTestId('topics-inbox-clear-filter').click()
  await expect(page.getByTestId('topics-inbox-filter')).toHaveCount(0)
  await expect(page.getByTestId('topics-inbox-card-I-question')).toBeVisible()
  await expect(page.getByTestId('topics-inbox-notification-20')).toBeVisible()
})

test('主题页：点有会话行打开会话（宿主无服务时给中文反馈），点无会话行跳到计划任务', async ({ page }) => {
  await openTopics(page, { session: 'session-visual-app-topic-row' })
  await page.getByTestId('topic-row-topic-1').click()
  await expect(page.getByTestId('topics-feedback')).toHaveText('当前宿主没有提供会话导航服务，无法打开主题。')
  await expect(page.getByTestId('panel-tab-topics')).toHaveAttribute('aria-selected', 'true')

  await page.getByTestId('topic-more-topic-1').click()
  const menu = page.getByRole('menu')
  await expect(menu).toContainText('在计划中查看 T1')
  await expect(menu).toContainText('只看此主题的收件箱')
  await page.getByRole('menuitem', { name: '在计划中查看 T1' }).click()
  await expect(page.getByTestId('panel-tab-plan')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('plan-views')).toBeVisible()
  await page.getByTestId('plan-view-tab-list').click()
  await expect(page.getByTestId('plan-list-detail-T1')).toBeVisible()

  await page.getByTestId('panel-tab-topics').click()
  await page.getByTestId('topic-row-topic-2').click()
  await expect(page.getByTestId('panel-tab-plan')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('plan-list-detail-T2')).toBeVisible()
})

for (const theme of ['light', 'dark'] as const) {
  for (const size of Object.keys(VIEWPORTS) as Size[]) {
    test(`截图基线：主题页 / ${theme} / ${size}`, async ({ page }) => {
      await openTopics(page, { theme, size, session: 'session-visual-app-topics-shots' })
      await page.evaluate(() => document.fonts.ready)
      await page.mouse.move(0, 0)
      await expect(page.getByTestId('cowork-panel')).toHaveScreenshot(`topics-${theme}-${size}.png`)
    })
  }
}
