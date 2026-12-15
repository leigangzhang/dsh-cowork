/**
 * The right panel's 工作项 list (migrated from the lab `document-list.spec.ts`):
 * stage grouping and counts, stage filter and title search, row → viewer, the
 * diagram/canvas placeholders, confirm moving a row to 已完成, and the
 * empty/error/retry surfaces. Fixtures: W1 markdown (T4, pending suggestions),
 * W2 diagram (T3), W3 canvas (T2), W4 a manual markdown draft.
 */
import { expect, test, type Page } from '@playwright/test'

const NOW = new Date('2026-12-05T09:16:00.000Z')
const VIEWPORTS = {
  wide: { width: 1440, height: 900, sidebar: '&sidebar=1100' },
  narrow: { width: 1024, height: 720, sidebar: '' },
} as const
type Size = keyof typeof VIEWPORTS

async function openApp(
  page: Page,
  options: { readonly theme?: 'light' | 'dark'; readonly size?: Size; readonly session: string },
): Promise<void> {
  const { theme = 'light', size = 'wide', session } = options
  await page.setViewportSize(VIEWPORTS[size])
  await page.clock.setFixedTime(NOW)
  await page.goto(`/?theme=${theme}&session=${session}${VIEWPORTS[size].sidebar}`)
  await expect(page.getByTestId('cowork-panel')).toBeVisible()
}

async function openList(page: Page): Promise<void> {
  await page.getByTestId('panel-tab-documents').click()
  await expect(page.getByTestId('document-list')).toHaveAttribute('data-loaded', 'true')
}

/** Hold the event stream so its hello cannot trigger the retry before the button click. */
async function holdEvents(page: Page): Promise<Array<() => Promise<void>>> {
  const held: Array<() => Promise<void>> = []
  await page.route('**/api/cowork/events*', async (route) => {
    held.push(async () => { await route.abort() })
  })
  return held
}

async function releaseEvents(held: ReadonlyArray<() => Promise<void>>): Promise<void> {
  for (const abort of held) await abort()
}

test('工作项列表：按阶段分组、计数与副标题', async ({ page }) => {
  await openApp(page, { session: 'session-visual-plan-doc-list-groups' })
  await openList(page)
  await expect(page.getByTestId('document-filter-all')).toContainText('4')
  await expect(page.getByTestId('document-filter-confirm')).toContainText('3')
  await expect(page.getByTestId('document-filter-feedback')).toContainText('0')
  await expect(page.getByTestId('document-filter-active')).toContainText('1')

  const confirm = page.getByTestId('document-group-confirm')
  await expect(confirm.locator('.cwl-wil-group-head')).toContainText('3')
  await expect(confirm.getByTestId('document-row-W1')).toBeVisible()
  await expect(page.getByTestId('document-row-W1')).toHaveAttribute('data-stage', 'confirm')
  await expect(page.getByTestId('document-row-sub-W1')).toHaveText('列表视图 · T4 · 批注 1')
  await expect(page.getByTestId('document-row-sub-W2')).toHaveText('实时推送 · T3')
  await expect(page.getByTestId('document-row-sub-W4')).toHaveText('手动打开')
  await expect(page.getByTestId('document-group-active').getByTestId('document-row-W4')).toBeVisible()
  await expect(page.getByTestId('document-group-done')).toHaveCount(0)
  await expect(page.getByTestId('document-group-feedback')).toHaveCount(0)
})

test('工作项列表：阶段筛选与按标题搜索', async ({ page }) => {
  await openApp(page, { session: 'session-visual-plan-doc-list-filter' })
  await openList(page)
  await page.getByTestId('document-filter-active').click()
  await expect(page.getByTestId('document-filter-active')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('document-group-confirm')).toHaveCount(0)
  await expect(page.getByTestId('document-row-W4')).toBeVisible()
  await expect(page.getByTestId('document-row-W1')).toHaveCount(0)

  await page.getByTestId('document-filter-all').click()
  await page.getByTestId('document-search-toggle').click()
  await page.getByTestId('document-search').fill('收件箱')
  await expect(page.getByTestId('document-row-W3')).toBeVisible()
  await expect(page.getByTestId('document-row-W4')).toBeVisible()
  await expect(page.getByTestId('document-row-W1')).toHaveCount(0)
  await expect(page.getByTestId('document-row-W2')).toHaveCount(0)
  await page.getByTestId('document-search').fill('不存在的标题')
  await expect(page.getByTestId('document-none')).toBeVisible()
  // 收起搜索时清空过滤。
  await page.getByTestId('document-search-toggle').click()
  await expect(page.getByTestId('document-search')).toHaveCount(0)
  await expect(page.getByTestId('document-row-W1')).toBeVisible()
})

test('工作项列表：点行打开查看器，diagram/canvas 显示占位，返回回到列表', async ({ page }) => {
  await openApp(page, { session: 'session-visual-plan-doc-list-open' })
  await openList(page)
  const row = page.getByTestId('document-row-W2')
  await expect(row.locator('.cwl-wil-kind')).toHaveText('图')
  await row.click()
  await expect(page.getByTestId('document-tab')).toBeVisible()
  await expect(page.getByTestId('document-tab')).toHaveAttribute('data-mode', 'diagram')
  await expect(page.getByTestId('document-unsupported')).toContainText('此类型文档将在后续阶段提供查看与编辑。')
  await expect(page.getByTestId('document-path')).toHaveText('docs/p6-runtime-flow.mmd')
  await page.getByTestId('document-back').click()
  await expect(page.getByTestId('document-list')).toHaveAttribute('data-loaded', 'true')

  const canvas = page.getByTestId('document-row-W3')
  await expect(canvas.locator('.cwl-wil-kind')).toHaveText('画')
  await canvas.click()
  await expect(page.getByTestId('document-tab')).toHaveAttribute('data-mode', 'canvas')
  await expect(page.getByTestId('document-unsupported')).toBeVisible()
  await expect(page.getByTestId('document-back')).toBeVisible()
  await page.getByTestId('document-back').click()
  await expect(page.getByTestId('document-list')).toBeVisible()
})

test('工作项标签：确认后行移到已完成，展开可见', async ({ page }) => {
  await openApp(page, { session: 'session-visual-plan-doc-list-confirm' })
  await openList(page)
  await page.getByTestId('document-row-W4').click()
  await expect(page.getByTestId('document-tab')).toBeVisible()
  await page.getByTestId('document-confirm').click()
  await expect(page.getByTestId('document-confirm')).toHaveText('已确认')
  await expect(page.getByTestId('document-confirm')).toBeDisabled()
  await page.getByTestId('document-back').click()
  await expect(page.getByTestId('document-list')).toHaveAttribute('data-loaded', 'true')
  await expect(page.getByTestId('document-group-active')).toHaveCount(0)
  const toggle = page.getByTestId('document-done-toggle')
  await expect(toggle).toContainText('已完成 1 个工作项 · 收件箱验收记录')
  await expect(page.getByTestId('document-row-W4')).toHaveCount(0)
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByTestId('document-row-W4')).toHaveAttribute('data-stage', 'done')
})

test('工作项标签：标签头面包屑、建议汇总与源码视图', async ({ page }) => {
  await openApp(page, { session: 'session-visual-plan-doc-list-header' })
  await openList(page)
  await page.getByTestId('document-row-W1').click()
  await expect(page.getByTestId('document-crumb')).toHaveText('docs/p2-board.md · 工作项 · 列表视图 T4')
  await expect(page.getByTestId('document-mode-review')).toHaveCount(0)
  await expect(page.getByTestId('suggestion-summary')).toContainText('建议 3 处')
  await expect(page.getByTestId('document-revision')).toHaveText('r1')

  await page.getByTestId('document-thread-count').click()
  await expect(page.getByTestId('document-tab')).toHaveAttribute('data-threads', 'hidden')
  await expect(page.getByTestId('annotation-gutter')).toBeHidden()
  await page.getByTestId('document-thread-count').click()
  await expect(page.getByTestId('annotation-gutter')).toBeVisible()

  await page.getByTestId('document-mode-source').click()
  await expect(page.getByTestId('document-source').locator('li').first()).toContainText('# 列表视图设计方案')
})

test('工作项列表：空态与加载失败重试', async ({ page }) => {
  await page.route('**/api/cowork/studio*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ entries: [] }),
    })
  })
  await openApp(page, { session: 'session-visual-plan-doc-list-empty' })
  await page.getByTestId('panel-tab-documents').click()
  await expect(page.getByTestId('panel-body-documents').getByTestId('panel-empty')).toContainText(
    '还没有工作项。主题产出文档、图表或画布后，会出现在这里。',
  )
})

test('工作项列表：加载失败显示错误并重试成功', async ({ page }) => {
  let allow = false
  await page.route('**/api/cowork/studio*', async (route) => {
    if (!allow) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'internal', message: '工作项接口暂不可用' } }),
      })
      return
    }
    await route.continue()
  })
  const held = await holdEvents(page)
  await openApp(page, { session: 'session-visual-plan-doc-list-retry' })
  await page.getByTestId('panel-tab-documents').click()
  await expect(page.getByTestId('document-list-error')).toContainText('服务器内部错误')
  allow = true
  await page.getByTestId('document-list-retry').click()
  await expect(page.getByTestId('document-list')).toHaveAttribute('data-loaded', 'true')
  await expect(page.getByTestId('document-row-W1')).toBeVisible()
  await releaseEvents(held)
})

for (const theme of ['light', 'dark'] as const) {
  for (const size of Object.keys(VIEWPORTS) as Size[]) {
    test(`截图基线：默认列表 / ${theme} / ${size}`, async ({ page }) => {
      await openApp(page, { theme, size, session: `session-visual-plan-doc-list-shot-default-${theme}-${size}` })
      await openList(page)
      await page.evaluate(() => document.fonts.ready)
      await page.mouse.move(0, 0)
      await expect(page.getByTestId('cowork-panel')).toHaveScreenshot(`document-list-default-${theme}-${size}.png`)
    })

    test(`截图基线：筛选后 / ${theme} / ${size}`, async ({ page }) => {
      await openApp(page, { theme, size, session: `session-visual-plan-doc-list-shot-filter-${theme}-${size}` })
      await openList(page)
      await page.getByTestId('document-filter-active').click()
      await expect(page.getByTestId('document-group-confirm')).toHaveCount(0)
      await page.evaluate(() => document.fonts.ready)
      await page.mouse.move(0, 0)
      await expect(page.getByTestId('cowork-panel')).toHaveScreenshot(`document-list-filtered-${theme}-${size}.png`)
    })

    test(`截图基线：已完成展开 / ${theme} / ${size}`, async ({ page }) => {
      await openApp(page, { theme, size, session: `session-visual-plan-doc-list-shot-done-${theme}-${size}` })
      await openList(page)
      await page.getByTestId('document-row-W4').click()
      await expect(page.getByTestId('document-tab')).toBeVisible()
      await page.getByTestId('document-confirm').click()
      await expect(page.getByTestId('document-confirm')).toHaveText('已确认')
      await page.getByTestId('document-back').click()
      await expect(page.getByTestId('document-list')).toHaveAttribute('data-loaded', 'true')
      await page.getByTestId('document-done-toggle').click()
      await expect(page.getByTestId('document-row-W4')).toBeVisible()
      await page.evaluate(() => document.fonts.ready)
      await page.mouse.move(0, 0)
      await expect(page.getByTestId('cowork-panel')).toHaveScreenshot(`document-list-done-${theme}-${size}.png`)
    })
  }
}
