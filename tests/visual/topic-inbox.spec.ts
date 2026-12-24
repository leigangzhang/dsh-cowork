/**
 * Inline inbox of the topics page (migrated from the lab `inbox*.spec.ts`
 * expectations): every pending card is expanded, pending cards come first,
 * resolved items and notifications are mixed by time after them, notes gate
 * the reply action, writes keep the card with a retryable error receipt, and
 * there is no separate inbox page, notification area or unread dot.
 */
import { expect, test, type Page } from '@playwright/test'

const NOW = new Date('2026-12-05T09:16:00.000Z')
const VIEWPORTS = {
  wide: { width: 1440, height: 900, sidebar: '&sidebar=wide' },
  narrow: { width: 1024, height: 720, sidebar: '' },
} as const
type Size = keyof typeof VIEWPORTS

async function openInbox(
  page: Page,
  options: { readonly theme?: 'light' | 'dark'; readonly size?: Size; readonly session?: string } = {},
): Promise<void> {
  const { theme = 'light', size = 'narrow', session = 'session-visual-app-inbox' } = options
  await page.setViewportSize(VIEWPORTS[size])
  await page.clock.setFixedTime(NOW)
  await page.goto(`/?theme=${theme}&session=${session}${VIEWPORTS[size].sidebar}`)
  await expect(page.getByTestId('cowork-panel')).toBeVisible()
  await page.getByTestId('panel-tab-topics').click()
  await expect(page.getByTestId('topics-inbox')).toBeVisible()
  await expect(page.getByTestId('topic-list')).toBeVisible()
}

async function cardIds(page: Page): Promise<string[]> {
  return page.locator('[data-testid^="topics-inbox-card-"]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-testid') ?? ''))
}

async function historyIds(page: Page): Promise<string[]> {
  return page.locator('[data-testid^="topics-inbox-notification-"], [data-testid^="topics-inbox-done-"]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-testid') ?? ''))
}

test('收件箱：待处理卡片全部展开并按时间从新到旧排序', async ({ page }) => {
  await openInbox(page, { session: 'session-visual-app-inbox-order' })
  await expect(page.locator('.cwl-topics-inbox-h')).toHaveText('收件箱 · 全部类型')
  await expect(page.locator('.cwl-topics-inbox-count')).toHaveText('3 项 · 按时间从新到旧')
  expect(await cardIds(page)).toEqual([
    'topics-inbox-card-I-approval',
    'topics-inbox-card-I-blocker',
    'topics-inbox-card-I-question',
  ])

  await expect(page.getByTestId('topics-inbox-approval-I-approval')).toHaveText('npm run check:repo-rules')
  await expect(page.getByTestId('topics-inbox-card-I-approval')).toContainText('权限审批：运行检查命令')
  await expect(page.getByTestId('topics-inbox-action-I-approval-allow_once')).toBeVisible()
  await expect(page.getByTestId('topics-inbox-action-I-approval-reject')).toBeVisible()
  await expect(page.getByTestId('topics-inbox-open-I-approval')).toHaveText('打开会话')
  await expect(page.getByTestId('topics-inbox-note-I-approval')).toHaveCount(0)

  await expect(page.getByTestId('topics-inbox-card-I-blocker')).toContainText('第二行说明。')
  await expect(page.getByTestId('topics-inbox-note-I-blocker')).toBeVisible()
  await expect(page.getByTestId('topics-inbox-action-I-blocker-answer')).toBeDisabled()
  await page.getByTestId('topics-inbox-note-I-blocker').fill('按消息时间')
  await expect(page.getByTestId('topics-inbox-action-I-blocker-answer')).toBeEnabled()
})

test('收件箱：退回修改进入编辑态并可取消', async ({ page }) => {
  await openInbox(page, { session: 'session-visual-app-inbox-revise' })
  await page.getByTestId('topics-inbox-action-I-question-revise').click()
  await expect(page.getByTestId('topics-inbox-revise-cancel-I-question')).toBeVisible()
  await expect(page.getByTestId('topics-inbox-note-I-question')).toHaveAttribute('placeholder', '写下修改要求（可不写）')
  await expect(page.getByTestId('topics-inbox-action-I-question-revise')).toHaveText('提交')
  await page.getByTestId('topics-inbox-revise-cancel-I-question').click()
  await expect(page.getByTestId('topics-inbox-revise-cancel-I-question')).toHaveCount(0)
  await expect(page.getByTestId('topics-inbox-note-I-question')).toHaveCount(0)
})

test('收件箱：处理结果与通知按时间混排在待处理卡片之后，无独立通知区/计数/未读点', async ({ page }) => {
  await openInbox(page, { session: 'session-visual-app-inbox-history' })
  expect(await historyIds(page)).toEqual([
    'topics-inbox-notification-21',
    'topics-inbox-notification-20',
    'topics-inbox-done-I-done-answer',
    'topics-inbox-done-I-done-question',
  ])
  const feedOrder = await page.getByTestId('topics-inbox').evaluate((root) => {
    const nodes = [...root.querySelectorAll('[data-testid^="topics-inbox-card-"], [data-testid^="topics-inbox-notification-"], [data-testid^="topics-inbox-done-"]')]
    return nodes.map((node) => node.getAttribute('data-testid') ?? '')
  })
  expect(feedOrder).toEqual([
    'topics-inbox-card-I-approval',
    'topics-inbox-card-I-blocker',
    'topics-inbox-card-I-question',
    'topics-inbox-notification-21',
    'topics-inbox-notification-20',
    'topics-inbox-done-I-done-answer',
    'topics-inbox-done-I-done-question',
  ])
  await expect(page.getByTestId('topics-inbox-notification-21')).toContainText('统一收件箱')
  await expect(page.getByTestId('topics-inbox-notification-21')).toContainText('合入 main')
  await expect(page.getByTestId('topics-inbox-resolution-I-done-answer')).toContainText('回复')
  await expect(page.getByTestId('topics-inbox-resolution-I-done-answer')).toContainText('按消息时间')
  await expect(page.getByTestId('topics-inbox-resolution-I-done-question')).toContainText('仍然接受')

  await expect(page.locator('.cwl-panel-tab')).toHaveText(['计划', '主题', '工作项', '项目记忆', '活动'])
  await expect(page.getByTestId('panel-tab-inbox')).toHaveCount(0)
  await expect(page.getByTestId('panel-tab-notifications')).toHaveCount(0)
  await expect(page.getByTestId('cw-inbox')).toHaveCount(0)
  await expect(page.getByTestId('cw-needs-you-banner')).toHaveCount(0)
})

test('收件箱：处理掉待处理卡片后换成处理结果', async ({ page }) => {
  await openInbox(page, { session: 'session-visual-app-inbox-resolve' })
  await page.getByTestId('topics-inbox-action-I-approval-allow_once').click()
  await expect(page.getByTestId('topics-inbox-card-I-approval')).toHaveCount(0)
  await expect(page.getByTestId('topics-inbox-resolution-I-approval')).toContainText('允许一次')
  await expect(page.locator('.cwl-topics-inbox-count')).toContainText('2 项')
})

test('收件箱：回复写入留言并换成处理结果', async ({ page }) => {
  await openInbox(page, { session: 'session-visual-app-inbox-reply' })
  await page.getByTestId('topics-inbox-note-I-blocker').fill('按消息时间')
  await page.getByTestId('topics-inbox-action-I-blocker-answer').click()
  await expect(page.getByTestId('topics-inbox-card-I-blocker')).toHaveCount(0)
  await expect(page.getByTestId('topics-inbox-resolution-I-blocker')).toContainText('回复')
  await expect(page.getByTestId('topics-inbox-resolution-I-blocker')).toContainText('按消息时间')
})

test('收件箱：写失败保留卡片并显示中文错误回执，重试后成功', async ({ page }) => {
  let attempts = 0
  await page.route('**/api/cowork/inbox/I-question/resolve', async (route) => {
    attempts += 1
    if (attempts === 1) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'internal', message: '写入失败' } }),
      })
      return
    }
    await route.continue()
  })
  await openInbox(page, { session: 'session-visual-app-inbox-retry' })
  await page.getByTestId('topics-inbox-action-I-question-accept').click()
  await expect(page.getByTestId('topics-inbox-error')).toBeVisible()
  await expect(page.getByTestId('topics-inbox-error')).toContainText('服务器内部错误')
  await expect(page.getByTestId('topics-inbox-card-I-question')).toBeVisible()
  await page.getByTestId('topics-inbox-retry').click()
  await expect(page.getByTestId('topics-inbox-card-I-question')).toHaveCount(0)
  await expect(page.getByTestId('topics-inbox-resolution-I-question')).toContainText('仍然接受')
  expect(attempts).toBeGreaterThanOrEqual(2)
})

for (const theme of ['light', 'dark'] as const) {
  for (const size of Object.keys(VIEWPORTS) as Size[]) {
    test(`截图基线：收件箱按主题筛选 / ${theme} / ${size}`, async ({ page }) => {
      await openInbox(page, { theme, size, session: 'session-visual-app-inbox-shots' })
      await page.getByTestId('topic-filter-topic-1').click()
      await expect(page.getByTestId('topics-inbox-filter')).toHaveText('只看「统一收件箱」')
      await page.evaluate(() => document.fonts.ready)
      await page.mouse.move(0, 0)
      await expect(page.getByTestId('cowork-panel')).toHaveScreenshot(`topic-inbox-filtered-${theme}-${size}.png`)
    })
  }
}
