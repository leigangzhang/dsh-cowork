/**
 * Block editing inside the work-item edit mode (migrated from the lab
 * `block-editor.spec.ts`; the lab's `?view=block-editor` demo page does not
 * exist in this repo, so the W1 document is driven instead). The CodeMirror
 * editor is lazily loaded from `client.codemirror.js` by the harness
 * `require.async` shim; the toolbar formats Markdown and Mod-Enter saves.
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
  await page.getByTestId('panel-tab-documents').click()
  await expect(page.getByTestId('document-list')).toHaveAttribute('data-loaded', 'true')
  await page.getByTestId('document-row-W1').click()
  await expect(page.getByTestId('document-tab')).toBeVisible()
  await page.getByTestId('document-mode-edit').click()
  await expect(page.getByTestId('editable-document')).toBeVisible()
}

/** Click the block at line 3 and wait for the lazily loaded CodeMirror editor. */
async function openBlock(page: Page): Promise<void> {
  await page.getByTestId('edit-block-3').click()
  await expect(page.getByTestId('block-editor')).toHaveAttribute('data-line-start', '3')
  await expect(page.getByTestId('block-editor-input')).toBeVisible()
}

test('块内编辑：选中段落加粗，Mod-Enter 保存后出现 strong，版本 + 1', async ({ page }) => {
  await openApp(page, { session: 'session-visual-plan-doc-block-bold' })
  await openBlock(page)
  const input = page.getByTestId('block-editor-input')
  await input.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.getByTestId('block-format-bold').click()
  await page.keyboard.press('ControlOrMeta+Enter')

  await expect(page.getByTestId('edit-block-active')).toHaveCount(0)
  await expect(page.getByTestId('document-revision')).toHaveText('r2')
  const paragraph = page.getByTestId('edit-block-3')
  await expect(paragraph.locator('strong')).toContainText('列表视图把 Feature 分组')
})

test('块内编辑：Escape 取消不改，同一时刻只有一个块编辑器', async ({ page }) => {
  await openApp(page, { session: 'session-visual-plan-doc-block-cancel' })
  await openBlock(page)

  // 已有编辑器时点别的块不会开第二个。
  await page.getByTestId('edit-block-5').click()
  await expect(page.getByTestId('block-editor')).toHaveCount(1)
  await expect(page.getByTestId('block-editor')).toHaveAttribute('data-line-start', '3')

  await page.getByTestId('block-editor-input').click()
  await page.keyboard.type('不应保存')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('block-editor')).toHaveCount(0)
  await expect(page.getByTestId('document-revision')).toHaveText('r1')
  await expect(page.getByText('不应保存')).toHaveCount(0)
  await expect(page.getByTestId('edit-block-3')).toContainText('列表视图把 Feature 分组')
})

test('段落样式下拉改标题级别，按钮按当前格式亮起', async ({ page }) => {
  await openApp(page, { session: 'session-visual-plan-doc-block-style' })
  await openBlock(page)
  const style = page.getByTestId('block-format-heading')
  await expect(style).toContainText('正文')
  await style.click()
  await page.getByTestId('block-style-3').click()
  await expect(style).toContainText('标题 3')
  await expect(page.getByTestId('block-editor-input')).toContainText('### ')
  await page.getByTestId('block-format-task').click()
  await expect(page.getByTestId('block-format-task')).toHaveAttribute('aria-pressed', 'true')
  await expect(style).toContainText('正文')
})

for (const theme of ['light', 'dark'] as const) {
  for (const size of Object.keys(VIEWPORTS) as Size[]) {
    test(`截图基线：块内编辑 / ${theme} / ${size}`, async ({ page }) => {
      await openApp(page, { theme, size, session: `session-visual-plan-doc-block-shot-${theme}-${size}` })
      await openBlock(page)
      await expect(page.getByTestId('edit-block-active').locator('.cm-content')).toBeVisible()
      await page.evaluate(() => document.fonts.ready)
      await page.mouse.move(0, 0)
      await expect(page.getByTestId('cowork-panel')).toHaveScreenshot(`block-editor-${theme}-${size}.png`)
    })
  }
}
