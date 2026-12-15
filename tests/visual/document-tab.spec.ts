/**
 * Work-item tab and markdown reading view (migrated from the lab
 * `document-tab.spec.ts`): opening W1 from the plan list goes through the
 * `openDocument` seam and switches the right panel to the 工作项 tab, the
 * header shows the crumb/path/revision/comment count, the mode segmented
 * control switches read/source/edit, and the comment toggle hides the gutter.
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

async function openDoc(page: Page, documentId = 'W1'): Promise<void> {
  await openList(page)
  await page.getByTestId(`document-row-${documentId}`).click()
  await expect(page.getByTestId('document-tab')).toBeVisible()
}

test('工作项标签：从计划列表的打开文档入口进入工作项标签并显示 W1', async ({ page }) => {
  await openApp(page, { size: 'wide', session: 'session-visual-plan-doc-tab-open' })
  await page.getByTestId('plan-view-tab-list').click()
  await page.getByTestId('plan-list-task-T4').hover()
  await page.getByTestId('plan-open-document-T4').click()
  await expect(page.getByTestId('panel-tab-documents')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('document-tab')).toBeVisible()
  await expect(page.getByTestId('document-crumb')).toContainText('· 工作项 ·')
  await expect(page.getByTestId('document-path')).toHaveText('docs/p2-board.md')
  await expect(page.getByTestId('document-revision')).toHaveText('r1')
  await expect(page.getByTestId('document-thread-count')).toHaveText('批注 1')
  await expect(page.getByTestId('document-tab')).toHaveAttribute('data-suggestions', '3')

  const body = page.getByTestId('document-body')
  await expect(body.locator('[data-source-line-start]').first()).toBeVisible()
  // 块级元素的源码行范围是 1 起、闭区间：标题在第 1 行，代码块在第 15–18 行。
  await expect(body.locator('h1[data-source-line-start="1"][data-source-line-end="1"]')).toHaveText('列表视图设计方案')
  await expect(body.locator('pre[data-source-line-start="15"][data-source-line-end="18"]')).toContainText('store.snapshot()')
  await expect(body).toContainText('列表视图把 Feature 分组')
  await expect(body).toContainText('const projection = await store.snapshot()')
  await expect(body).toContainText('已释放的取最近一条')
})

test('工作项标签：模式分段、批注开关、源码视图与返回列表', async ({ page }) => {
  await openApp(page, { size: 'wide', session: 'session-visual-plan-doc-tab-modes' })
  await openDoc(page)
  await expect(page.getByTestId('document-mode-read')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('document-mode-edit')).toHaveAttribute('aria-selected', 'false')

  await page.getByTestId('document-thread-count').click()
  await expect(page.getByTestId('document-tab')).toHaveAttribute('data-threads', 'hidden')
  await expect(page.getByTestId('annotation-gutter')).toBeHidden()
  await page.getByTestId('document-thread-count').click()
  await expect(page.getByTestId('document-tab')).toHaveAttribute('data-threads', 'shown')
  await expect(page.getByTestId('annotation-gutter')).toBeVisible()

  await page.getByTestId('document-mode-source').click()
  await expect(page.getByTestId('document-tab')).toHaveAttribute('data-mode', 'source')
  await expect(page.getByTestId('document-mode-source')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('document-source').locator('li').first()).toContainText('# 列表视图设计方案')

  await page.getByTestId('document-mode-edit').click()
  await expect(page.getByTestId('document-tab')).toHaveAttribute('data-mode', 'edit')
  await expect(page.getByTestId('editable-document')).toBeVisible()

  // 编辑态的头部返回按钮没有 document-back testid，沿用无障碍名称。
  await page.getByRole('button', { name: '返回工作项列表' }).click()
  await expect(page.getByTestId('document-list')).toHaveAttribute('data-loaded', 'true')

  await page.getByTestId('document-row-W1').click()
  await expect(page.getByTestId('document-tab')).toBeVisible()
  await page.getByTestId('document-back').click()
  await expect(page.getByTestId('document-list')).toBeVisible()
})

test('工作项标签：确认后按钮显示已确认并禁用，返回列表后 W1 移入已完成', async ({ page }) => {
  await openApp(page, { size: 'wide', session: 'session-visual-plan-doc-tab-confirm' })
  await openDoc(page)
  await expect(page.getByTestId('document-confirm')).toHaveText('确认')
  await expect(page.getByTestId('document-confirm')).toBeEnabled()
  await page.getByTestId('document-confirm').click()
  await expect(page.getByTestId('document-confirm')).toHaveText('已确认')
  await expect(page.getByTestId('document-confirm')).toBeDisabled()
  await expect(page.getByTestId('document-revision')).toHaveText('r1')

  await page.getByTestId('document-back').click()
  await expect(page.getByTestId('document-list')).toHaveAttribute('data-loaded', 'true')
  await expect(page.getByTestId('document-row-W1')).toHaveCount(0)
  await expect(page.getByTestId('document-done-toggle')).toContainText('已完成 1 个工作项 · 列表视图')
})

test('工作项标签：文档加载失败显示错误条，重试后加载并显示文档', async ({ page }) => {
  await openApp(page, { size: 'wide', session: 'session-visual-plan-doc-tab-retry' })
  await openList(page)
  const held: Array<() => Promise<void>> = []
  await page.route('**/api/cowork/events*', async (route) => {
    held.push(async () => { await route.abort() })
  })
  let allow = false
  await page.route('**/api/cowork/documents/W1*', async (route) => {
    if (!allow) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'internal', message: '文档接口暂不可用' } }),
      })
      return
    }
    await route.continue()
  })
  await page.getByTestId('document-row-W1').click()
  await expect(page.getByTestId('document-viewer-error')).toContainText('服务器内部错误')
  allow = true
  await page.getByTestId('document-retry').click()
  await expect(page.getByTestId('document-tab')).toBeVisible()
  await expect(page.getByTestId('document-path')).toHaveText('docs/p2-board.md')
  for (const abort of held) await abort()
})

for (const theme of ['light', 'dark'] as const) {
  for (const size of Object.keys(VIEWPORTS) as Size[]) {
    test(`截图基线：工作项标签阅读态 / ${theme} / ${size}`, async ({ page }) => {
      await openApp(page, { theme, size, session: `session-visual-plan-doc-tab-shot-${theme}-${size}` })
      await openDoc(page)
      await expect(page.getByTestId('document-mode-read')).toHaveAttribute('aria-selected', 'true')
      await page.evaluate(() => document.fonts.ready)
      await page.mouse.move(0, 0)
      await expect(page.getByTestId('cowork-panel')).toHaveScreenshot(`document-tab-${theme}-${size}.png`)
    })
  }
}
