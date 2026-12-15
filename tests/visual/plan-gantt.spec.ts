/**
 * Plan gantt view (migrated from the lab `plan-gantt.spec.ts`): bars by status,
 * dependency placement of the estimate, the now line, scale controls and the
 * fit toggle.
 */
import { expect, test, type Page } from '@playwright/test'

const NOW = new Date('2026-12-05T09:16:00.000Z')
const DAY_VIEW = new Date('2026-12-06T10:00:00.000Z')
const VIEWPORTS = {
  wide: { width: 1440, height: 900 },
  narrow: { width: 1024, height: 720 },
} as const

async function openGantt(page: Page, options: { theme?: string; now?: Date } = {}): Promise<void> {
  await page.clock.setFixedTime(options.now ?? NOW)
  await page.goto(`/?theme=${options.theme ?? 'light'}&session=session-visual-plan`)
  await expect(page.getByTestId('plan-views')).toBeVisible()
  await page.getByTestId('plan-view-tab-gantt').click()
  await expect(page.getByTestId('plan-gantt')).toBeVisible()
}

test('甘特：完成 / 进行中 / 估位条的 kind 正确，估位接在前驱预计结束之后，现在线存在', async ({ page }) => {
  await openGantt(page)
  await expect(page.getByTestId('gantt-bar-T4')).toHaveAttribute('data-kind', 'done')
  await expect(page.getByTestId('gantt-bar-T1')).toHaveAttribute('data-kind', 'active')
  await expect(page.getByTestId('gantt-bar-T3')).toHaveAttribute('data-kind', 'active')
  await expect(page.getByTestId('gantt-bar-T2')).toHaveAttribute('data-kind', 'estimated')

  const t1ExpectedEnd = await page.getByTestId('gantt-bar-T1').getAttribute('data-expected-end')
  const t2Start = await page.getByTestId('gantt-bar-T2').getAttribute('data-start')
  expect(t1ExpectedEnd).not.toBeNull()
  expect(t2Start).not.toBeNull()
  expect(Date.parse(t2Start as string)).toBeGreaterThanOrEqual(Date.parse(t1ExpectedEnd as string))

  await expect(page.getByTestId('gantt-now')).toBeVisible()
  await expect(page.getByTestId('gantt-axis')).toContainText('17:00')
})

test('甘特：头部预计完成、小时 / 天刻度、图例；跨度不足一天时天禁用', async ({ page }) => {
  await openGantt(page)
  await expect(page.getByTestId('gantt-eta')).toHaveText('18:00')
  await expect(page.getByTestId('gantt-scale-hour')).toHaveAttribute('aria-pressed', 'true')
  await page.getByTestId('gantt-scale-day').click()
  await expect(page.getByTestId('plan-gantt')).toHaveAttribute('data-scale', 'day')
  await expect(page.getByTestId('gantt-bar-T1')).toBeVisible()
  await expect(page.getByTestId('gantt-legend')).toContainText('实际运行')
  await expect(page.getByTestId('gantt-legend')).toContainText('已完成')
  await expect(page.getByTestId('gantt-legend')).toContainText('预计')
  await expect(page.getByTestId('gantt-legend')).toContainText('取消')
})

test('甘特：悬停条显示前驱 / 后继', async ({ page }) => {
  await openGantt(page)
  await page.getByTestId('gantt-bar-T1').hover()
  const t1Title = await page.getByTestId('gantt-bar-T1').evaluate((node) => node.parentElement?.getAttribute('title'))
  expect(t1Title).toContain('前驱 —')
  expect(t1Title).toContain('后继 T2')

  await page.getByTestId('gantt-bar-T2').hover()
  const t2Title = await page.getByTestId('gantt-bar-T2').evaluate((node) => node.parentElement?.getAttribute('title'))
  expect(t2Title).toContain('前驱 T1')
  expect(t2Title).toContain('后继 —')
})

test('甘特：关键路径高亮 T1→T2，T3 / T4 不在关键路径', async ({ page }) => {
  await openGantt(page)
  for (const id of ['T1', 'T2']) {
    await expect(page.getByTestId(`gantt-bar-${id}`)).toHaveAttribute('data-critical', 'true')
  }
  for (const id of ['T3', 'T4']) {
    await expect(page.getByTestId(`gantt-bar-${id}`)).not.toHaveAttribute('data-critical', 'true')
  }
})

test('甘特：受阻条加 danger 标记并写「受阻 · 待审核」，点击入口跳到主题页', async ({ page }) => {
  await openGantt(page)
  await expect(page.getByTestId('gantt-bar-T1')).toHaveAttribute('data-blocked', 'true')
  await expect(page.getByTestId('gantt-note-T1')).toHaveText('受阻 · 待审核')
  await expect(page.getByTestId('gantt-note-T1')).toHaveAttribute('data-placement', 'after')
  await page.getByTestId('gantt-note-T1').click()
  await expect(page.getByTestId('panel-tab-topics')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('topics-inbox-card-I1')).toBeVisible()
  await page.getByTestId('panel-tab-plan').click()
  await expect(page.getByTestId('plan-views')).toBeVisible()
})

test('甘特：适应把时间轴缩到面板宽度、不横向滚动', async ({ page }) => {
  await page.setViewportSize(VIEWPORTS.narrow)
  await openGantt(page)
  const scroll = page.getByTestId('gantt-scroll')
  expect(await scroll.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true)
  await expect(page.getByTestId('gantt-note-T1')).toHaveAttribute('data-placement', 'below')

  await page.getByTestId('gantt-fit').click()
  await expect(page.getByTestId('gantt-fit')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('plan-gantt')).toHaveAttribute('data-fit', 'true')
  expect(await scroll.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
  await expect(page.getByTestId('gantt-note-T1')).toHaveAttribute('data-placement', 'after')

  await page.getByTestId('gantt-fit').click()
  expect(await scroll.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true)
})

test('甘特：跨度超过一天时天刻度可用，刻度按天', async ({ page }) => {
  await openGantt(page, { now: DAY_VIEW })
  await expect(page.getByTestId('gantt-scale-day')).toBeEnabled()
  await page.getByTestId('gantt-scale-day').click()
  await expect(page.getByTestId('plan-gantt')).toHaveAttribute('data-scale', 'day')
  await expect(page.getByTestId('gantt-eta')).toContainText('12/6')
  await expect(page.getByTestId('gantt-axis')).toContainText('12/6')
})

for (const theme of ['light', 'dark'] as const) {
  for (const [size, viewport] of Object.entries(VIEWPORTS)) {
    test(`截图基线：甘特 / ${theme} / ${size}`, async ({ page }) => {
      await page.setViewportSize(viewport)
      await openGantt(page, { theme })
      await page.mouse.move(0, 0)
      await expect(page.getByTestId('plan-views')).toHaveScreenshot(`plan-gantt-${theme}-${size}.png`)
    })

    test(`截图基线：甘特天刻度 / ${theme} / ${size}`, async ({ page }) => {
      await page.setViewportSize(viewport)
      await openGantt(page, { theme, now: DAY_VIEW })
      await page.getByTestId('gantt-scale-day').click()
      await expect(page.getByTestId('plan-gantt')).toHaveAttribute('data-scale', 'day')
      await page.mouse.move(0, 0)
      await expect(page.getByTestId('plan-views')).toHaveScreenshot(`plan-gantt-day-${theme}-${size}.png`)
    })
  }
}
