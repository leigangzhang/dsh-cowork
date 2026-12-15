/**
 * Activity stream (migrated from the lab `activity.spec.ts` expectations):
 * day-grouped rows, recent 7 with "更早 N 条", category chips, target links
 * into the plan/topics pages, revocable interjections with a retryable error
 * receipt, and the empty/error surfaces.
 */
import { expect, test, type Page } from '@playwright/test'

const NOW = new Date('2026-12-05T09:16:00.000Z')
const VIEWPORTS = {
  wide: { width: 1440, height: 900, sidebar: '&sidebar=wide' },
  narrow: { width: 1024, height: 720, sidebar: '' },
} as const
type Size = keyof typeof VIEWPORTS

async function openActivity(
  page: Page,
  options: { readonly theme?: 'light' | 'dark'; readonly size?: Size; readonly session?: string } = {},
): Promise<void> {
  const { theme = 'light', size = 'narrow', session = 'session-visual-app-activity' } = options
  await page.setViewportSize(VIEWPORTS[size])
  await page.clock.setFixedTime(NOW)
  await page.goto(`/?theme=${theme}&session=${session}${VIEWPORTS[size].sidebar}`)
  await expect(page.getByTestId('cowork-panel')).toBeVisible()
  await page.getByTestId('panel-tab-activity').click()
  await expect(page.getByTestId('activity-stream')).toHaveAttribute('data-loaded', 'true')
}

const rows = (page: Page) => page.getByTestId('activity-stream').locator('.cwl-act-row')

test('活动流：按天分组，默认 7 条，更早 N 条展开全部', async ({ page }) => {
  await openActivity(page, { session: 'session-visual-app-activity-days' })
  await expect(page.locator('.cwl-act-day').first()).toContainText('今天')
  await expect(page.locator('.cwl-act-day-count').first()).toHaveText('9 条')
  await expect(rows(page)).toHaveCount(7)
  await expect(page.getByTestId('activity-more')).toHaveText(/更早 5 条/)
  await expect(page.getByTestId('activity-link-12')).toHaveText('计划')
  await expect(page.getByTestId('activity-revoke-12')).toHaveText('撤回')
  await expect(page.getByTestId('activity-row-1').getByRole('button')).toHaveCount(0)

  await page.getByTestId('activity-more').click()
  await expect(rows(page)).toHaveCount(12)
  await expect(page.getByTestId('activity-revoke-5')).toHaveText('撤回')
  await expect(page.getByTestId('activity-more')).toHaveCount(0)
  const dayLabels = await page.locator('.cwl-act-day').allInnerTexts()
  expect(dayLabels.map((text) => text.replace(/\s+/g, ' ').trim())).toEqual([
    '今天 9 条',
    '昨天 1 条',
    '12 月 3 日 2 条',
  ])
  for (const category of ['plan', 'topic', 'merge', 'asset', 'rule']) {
    await expect(page.locator(`.cwl-act-row[data-category="${category}"]`).first()).toBeVisible()
  }
})

test('活动流：类别筛选只留该类，空类显示空态', async ({ page }) => {
  await openActivity(page, { session: 'session-visual-app-activity-filter' })
  await page.getByTestId('activity-filter-rule').click()
  await expect(page.getByTestId('activity-filter-rule')).toHaveAttribute('aria-pressed', 'true')
  await expect(rows(page)).toHaveCount(3)
  await expect(page.locator('.cwl-act-row:not([data-category="rule"])')).toHaveCount(0)
  await expect(page.getByTestId('activity-row-11')).toContainText('运行参数 · 项目默认')
  await expect(page.getByTestId('activity-row-7')).toContainText('新规则 r2：子代理模型用 deepseek-flash')

  await page.getByTestId('activity-filter-topic').click()
  await expect(rows(page)).toHaveCount(2)
  await expect(page.locator('.cwl-act-row:not([data-category="topic"])')).toHaveCount(0)

  await page.getByTestId('activity-filter-merge').click()
  await expect(rows(page)).toHaveCount(1)
  await expect(page.getByTestId('activity-row-9')).toContainText('任务(T4) 合入 main')

  await page.getByTestId('activity-filter-asset').click()
  await expect(rows(page)).toHaveCount(2)
  await expect(page.getByTestId('activity-row-1').getByRole('button')).toHaveCount(0)

  await page.getByTestId('activity-filter-all').click()
  await expect(rows(page)).toHaveCount(7)
})

test('活动流：目标跳转到计划、收件箱聚焦与文档 pending seam', async ({ page }) => {
  await openActivity(page, { session: 'session-visual-app-activity-links' })
  await page.getByTestId('activity-link-12').click()
  await expect(page.getByTestId('panel-tab-plan')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('plan-views')).toBeVisible()

  await page.getByTestId('panel-tab-activity').click()
  await expect(page.getByTestId('activity-stream')).toBeVisible()
  await page.getByTestId('activity-link-6').click()
  await expect(page.getByTestId('panel-tab-topics')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('topics-inbox')).toBeVisible()

  await page.getByTestId('panel-tab-activity').click()
  await expect(page.getByTestId('activity-stream')).toBeVisible()
  await page.getByTestId('activity-link-10').click()
  await expect(page.getByTestId('panel-tab-documents')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('document-tab')).toBeVisible()
  await expect(page.getByTestId('document-crumb')).toContainText('列表视图 T4')
})

test('活动流：撤回插话后出现撤回记录并保留另一条撤回入口', async ({ page }) => {
  await openActivity(page, { session: 'session-visual-app-activity-revoke' })
  const requestRow = page.getByTestId('activity-row-12')
  await expect(requestRow).toContainText('插话 · 新需求')
  await page.getByTestId('activity-revoke-12').click()
  await expect(page.locator('.cwl-act-row', { hasText: '插话 · 撤回' })).toContainText('已撤回：给面板加个活动页')
  await expect(page.getByTestId('activity-row-12')).toHaveCount(0)
  await page.getByTestId('activity-more').click()
  await expect(page.getByTestId('activity-revoke-5')).toBeVisible()
})

test('活动流：撤回失败保留行并显示错误回执，重试后成功', async ({ page }) => {
  let attempts = 0
  await page.route('**/api/cowork/interjections/ij-req/revoke', async (route) => {
    attempts += 1
    if (attempts === 1) {
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'already_revoked', message: '这条插话已撤回' } }),
      })
      return
    }
    await route.continue()
  })
  await openActivity(page, { session: 'session-visual-app-activity-retry' })
  await page.getByTestId('activity-revoke-12').click()
  await expect(page.getByTestId('activity-revoke-error-12')).toBeVisible()
  await expect(page.getByTestId('activity-revoke-error-12')).toContainText('这条插话已撤回')
  await expect(page.getByTestId('activity-row-12')).toBeVisible()
  await page.getByTestId('activity-revoke-12').click()
  await expect(page.locator('.cwl-act-row', { hasText: '插话 · 撤回' })).toContainText('已撤回：给面板加个活动页')
  expect(attempts).toBeGreaterThanOrEqual(2)
})

test('活动流：空态与加载失败重试', async ({ page }) => {
  let failures = 1
  await page.route('**/api/cowork/activity*', async (route) => {
    if (failures > 0) {
      failures -= 1
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'internal', message: '活动接口暂不可用' } }),
      })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ entries: [] }),
    })
  })
  await page.clock.setFixedTime(NOW)
  await page.goto('/?session=session-visual-app-activity-empty')
  await expect(page.getByTestId('cowork-panel')).toBeVisible()
  await page.getByTestId('panel-tab-activity').click()
  await expect(page.getByTestId('activity-error')).toContainText('活动加载失败')
  await page.getByTestId('activity-retry').click()
  await expect(page.getByTestId('panel-empty')).toHaveText('还没有活动。')
})

for (const theme of ['light', 'dark'] as const) {
  for (const size of Object.keys(VIEWPORTS) as Size[]) {
    test(`截图基线：活动流默认 / ${theme} / ${size}`, async ({ page }) => {
      await openActivity(page, { theme, size, session: 'session-visual-app-activity-shots' })
      await page.evaluate(() => document.fonts.ready)
      await page.mouse.move(0, 0)
      await expect(page.getByTestId('cowork-panel')).toHaveScreenshot(`activity-default-${theme}-${size}.png`)
    })

    test(`截图基线：活动流筛选 / ${theme} / ${size}`, async ({ page }) => {
      await openActivity(page, { theme, size, session: 'session-visual-app-activity-shots' })
      await page.getByTestId('activity-filter-topic').click()
      await expect(rows(page)).toHaveCount(2)
      await page.evaluate(() => document.fonts.ready)
      await page.mouse.move(0, 0)
      await expect(page.getByTestId('cowork-panel')).toHaveScreenshot(`activity-filtered-${theme}-${size}.png`)
    })

    test(`截图基线：活动流展开 / ${theme} / ${size}`, async ({ page }) => {
      await openActivity(page, { theme, size, session: 'session-visual-app-activity-shots' })
      await page.getByTestId('activity-more').click()
      await expect(rows(page)).toHaveCount(12)
      await page.evaluate(() => document.fonts.ready)
      await page.mouse.move(0, 0)
      await expect(page.getByTestId('cowork-panel')).toHaveScreenshot(`activity-expanded-${theme}-${size}.png`)
    })
  }
}
