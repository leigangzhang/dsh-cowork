/**
 * Annotation layer over the reading view (migrated from the lab
 * `annotation-layer.spec.ts`): seeded thread/suggestions beside the body with
 * CSS Custom Highlights, expanding a card to reply/ask/resolve, the
 * selection toolbar (comment only — the protocol has no suggest draft),
 * accepting a suggestion bumps the revision and stales the replaced thread,
 * the in-reading suggestion preview/step/accept-all, the narrow marker rail,
 * the outline toggle, attachments and the edit-mode block round trip.
 */
import { expect, test, type Page } from '@playwright/test'

const NOW = new Date('2026-12-05T09:16:00.000Z')
const VIEWPORTS = {
  wide: { width: 1440, height: 900, sidebar: '&sidebar=884' },
  narrow: { width: 1024, height: 720, sidebar: '' },
} as const
type Size = keyof typeof VIEWPORTS

async function openDocument(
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
  await expect(page.getByTestId('annotated-document')).toBeVisible()
}

/** Select one text node range inside the body and fire the layer's selection read. */
async function selectText(page: Page, needle: string): Promise<void> {
  await page.evaluate((text) => {
    const doc = document.querySelector('[data-testid="annotated-doc"]')
    if (doc === null) throw new Error('没有正文')
    const walker = document.createTreeWalker(doc, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const at = (node.nodeValue ?? '').indexOf(text)
      if (at < 0) continue
      const range = document.createRange()
      range.setStart(node, at)
      range.setEnd(node, at + text.length)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      return
    }
    throw new Error(`正文里没有：${text}`)
  }, needle)
}

const highlightSizes = (page: Page): Promise<Record<string, number>> =>
  page.evaluate(() => {
    const sizes: Record<string, number> = {}
    CSS.highlights.forEach((highlight, name) => {
      let count = 0
      highlight.forEach(() => {
        count += 1
      })
      sizes[name] = count
    })
    return sizes
  })

test('阅读态：种子批注与建议贴边显示，文字有高亮', async ({ page }) => {
  await openDocument(page, { session: 'session-visual-plan-doc-anno-seed' })
  await expect(page.getByTestId('annotated-document')).toHaveAttribute('data-layout', 'gutter')
  const card = page.getByTestId('annotation-card-TH1')
  await expect(card).toContainText('这句话有点长，拆开更好读。')
  await expect(card).toContainText('1 条回复')
  await expect(card).toContainText('1 条建议')
  await expect(page.getByTestId('suggestion-card-SG2')).toContainText('默认展示当前计划，不额外选择')
  // 回应批注的 SG1 收在 TH1 卡里，不单独占一张卡。
  await expect(page.getByTestId('suggestion-card-SG1')).toHaveCount(0)
  expect(await highlightSizes(page)).toEqual({ 'cwl-anno': 1, 'cwl-anno-sugg': 2 })

  // 卡片贴着锚点：TH1 卡顶部与批注句子所在行在同一高度附近。
  const sentence = await page.evaluate(() => {
    let top = Number.NaN
    CSS.highlights.forEach((highlight, name) => {
      if (name !== 'cwl-anno') return
      highlight.forEach((range) => {
        if (range instanceof Range) top = range.getBoundingClientRect().top
      })
    })
    return top
  })
  const cardTop = (await card.boundingBox())?.y ?? 0
  expect(Math.abs(cardTop - sentence)).toBeLessThan(12)
})

test('批注卡：展开后回复、让主题修改、解决', async ({ page }) => {
  await openDocument(page, { session: 'session-visual-plan-doc-anno-thread' })
  const card = page.getByTestId('annotation-card-TH1')
  await card.click()
  await expect(card).toHaveAttribute('data-active', 'true')
  await expect(card).toContainText('好，我提一个短一点的版本。')
  await expect(page.getByTestId('linked-suggestion-SG1')).toContainText('让用户一眼看清任务在跑还是在等依赖')
  expect(await highlightSizes(page)).toEqual({ 'cwl-anno-active': 1, 'cwl-anno-sugg': 2 })

  await page.getByTestId('annotation-reply-TH1').fill('再短一点也行')
  await page.getByTestId('annotation-reply-TH1').press('Enter')
  await expect(card).toContainText('再短一点也行')
  await expect(page.getByTestId('annotation-reply-TH1')).toHaveValue('')

  await page.getByTestId('annotation-ask-TH1').click()
  await expect(page.getByTestId('annotation-asked-TH1')).toContainText('已请主题修改')

  await page.getByTestId('annotation-resolve-TH1').click()
  await expect(card).toHaveCount(0)
  await expect(page.getByTestId('document-thread-count')).toHaveText('批注 0')
  await page.getByTestId('annotation-resolved-toggle').click()
  await expect(page.getByTestId('annotation-resolved')).toContainText('这句话有点长')
})

test('选中工具条：只提供批注；写下后成为 TH2，Escape 取消草稿', async ({ page }) => {
  await openDocument(page, { session: 'session-visual-plan-doc-anno-selection' })
  await selectText(page, '活跃时间与 token')
  await expect(page.getByTestId('selection-toolbar')).toBeVisible()
  // 协议没有创建建议的路由，工具条不再有「建议修改」。
  await expect(page.getByTestId('selection-suggest')).toHaveCount(0)
  await page.getByTestId('selection-comment').click()
  await expect(page.getByTestId('selection-toolbar')).toHaveCount(0)
  await expect(page.getByTestId('annotation-draft')).toBeVisible()
  await expect(page.getByTestId('annotation-draft-input')).toBeFocused()
  await page.getByTestId('annotation-draft-input').fill('token 是本任务用量吗？')
  await page.getByTestId('annotation-draft-input').press('Enter')
  const added = page.getByTestId('annotation-card-TH2')
  await expect(added).toContainText('token 是本任务用量吗？')
  await expect(added).toHaveAttribute('data-active', 'true')
  await expect(page.getByTestId('document-thread-count')).toHaveText('批注 2')
  // 切到别的卡片后，新批注卡不再保持激活。
  await page.getByTestId('annotation-card-TH1').click()
  await expect(added).not.toHaveAttribute('data-active', 'true')

  // Escape 取消正在写的批注。
  await selectText(page, '窄面板')
  await page.getByTestId('selection-comment').click()
  await expect(page.getByTestId('annotation-draft')).toBeVisible()
  await page.getByTestId('annotation-draft-input').press('Escape')
  await expect(page.getByTestId('annotation-draft')).toHaveCount(0)
})

test('接受建议：文档版本 + 1，原文被替换的批注收进「找不到原文」', async ({ page }) => {
  await openDocument(page, { session: 'session-visual-plan-doc-anno-accept' })
  await page.getByTestId('annotation-card-TH1').click()
  await page.getByTestId('suggestion-accept-SG1').click()
  await expect(page.getByTestId('document-revision')).toHaveText('r2')
  await expect(page.getByTestId('annotated-doc')).toContainText('让用户一眼看清任务在跑还是在等依赖')
  await expect(page.getByTestId('annotation-gutter').getByTestId('annotation-card-TH1')).toHaveCount(1)
  await expect(page.getByTestId('annotation-stale').getByTestId('annotation-card-TH1')).toBeVisible()
  await expect(page.getByTestId('annotation-stale')).toContainText('找不到原文的批注（1）')
  await expect(page.getByTestId('annotation-stale')).toContainText('原文已改动')
  // 另两条建议随改动重定位，仍可处理。
  await expect(page.getByTestId('suggestion-card-SG2')).toBeVisible()
  await expect(page.getByTestId('suggestion-card-SG3')).toBeVisible()
  await expect(page.getByTestId('document-tab')).toHaveAttribute('data-suggestions', '2')
})

test('阅读里的建议：行内与整块预览、汇总卡逐处查看、全部接受', async ({ page }) => {
  await openDocument(page, { session: 'session-visual-plan-doc-anno-suggestions' })
  await expect(page.getByTestId('document-mode-review')).toHaveCount(0)
  await expect(page.getByTestId('suggestion-inline-SG1')).toHaveText('让用户一眼看清任务在跑还是在等依赖')
  await expect(page.getByTestId('suggestion-inline-SG2')).toHaveText('默认展示当前计划，不额外选择视图')
  await expect(page.getByTestId('suggestion-block-SG3')).toHaveText('列表视图的计数全部来自同一次投影。')
  const summary = page.getByTestId('suggestion-summary')
  await expect(summary).toContainText('建议 3 处')
  await expect(summary).toContainText('改为')

  await page.getByTestId('suggestion-step').click()
  await expect(page.getByTestId('annotation-card-TH1')).toHaveAttribute('data-active', 'true')
  await page.getByTestId('suggestion-step').click()
  await expect(page.getByTestId('suggestion-card-SG2')).toHaveAttribute('data-active', 'true')
  await page.getByTestId('suggestion-step').click()
  await expect(page.getByTestId('suggestion-card-SG3')).toHaveAttribute('data-active', 'true')

  await page.getByTestId('suggestion-accept-all').click()
  await expect(page.getByTestId('document-revision')).toHaveText('r4')
  await expect(page.getByTestId('suggestion-summary')).toHaveCount(0)
  const doc = page.getByTestId('annotated-doc')
  await expect(doc).toContainText('让用户一眼看清任务在跑还是在等依赖')
  await expect(doc).toContainText('默认展示当前计划，不额外选择视图')
  await expect(doc).toContainText('列表视图的计数全部来自同一次投影。')
})

test('窄栏：卡片收成标记轨，点标记浮出当前卡', async ({ page }) => {
  await openDocument(page, { size: 'narrow', session: 'session-visual-plan-doc-anno-rail' })
  await expect(page.getByTestId('annotated-document')).toHaveAttribute('data-layout', 'rail')
  await expect(page.getByTestId('annotation-marker-TH1')).toHaveText('2')
  await expect(page.getByTestId('annotation-marker-SG2')).toBeVisible()
  await expect(page.getByTestId('annotation-marker-SG3')).toBeVisible()
  await expect(page.getByTestId('annotation-card-TH1')).toHaveCount(0)
  await page.getByTestId('annotation-marker-TH1').click()
  await expect(page.getByTestId('annotation-card-TH1')).toHaveAttribute('data-floating', 'true')
  await page.getByTestId('annotation-marker-TH1').click()
  await expect(page.getByTestId('annotation-card-TH1')).toHaveCount(0)
})

test('编辑态：点块就地编辑，保存后版本 + 1，批注随改动重定位', async ({ page }) => {
  await openDocument(page, { session: 'session-visual-plan-doc-anno-edit' })
  await page.getByTestId('document-mode-edit').click()
  await expect(page.getByTestId('editable-document')).toBeVisible()
  // 代码块（第 15–18 行）是一个顶层块。
  await expect(page.getByTestId('edit-block-15')).toContainText('store.snapshot()')
  await page.getByTestId('edit-block-3').click()
  const editor = page.getByTestId('edit-block-active').locator('.cm-content')
  await expect(editor).toContainText('列表视图把 Feature 分组')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.type('注意：')
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(page.getByTestId('edit-block-active')).toHaveCount(0)
  await expect(page.getByTestId('document-revision')).toHaveText('r2')
  await expect(page.getByTestId('edit-block-3')).toContainText('注意：列表视图把 Feature 分组')

  await page.getByTestId('document-mode-read').click()
  await expect(page.getByTestId('annotation-moved-TH1')).toHaveText('位置已更新')
  await expect(page.getByTestId('document-tab')).toHaveAttribute('data-suggestions', '3')
})

test('阅读态：文档目录可展开收起；批注按钮是批注栏唯一入口', async ({ page }) => {
  await openDocument(page, { session: 'session-visual-plan-doc-anno-outline' })
  const toggle = page.getByTestId('outline-toggle')
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await toggle.click()
  await expect(page.getByTestId('document-outline')).toContainText('目标')
  await toggle.click()
  await expect(page.getByTestId('document-outline').locator('li')).toHaveCount(0)

  await page.getByTestId('document-thread-count').click()
  await expect(page.getByTestId('annotation-gutter')).toHaveCount(0)
  await expect(page.getByTestId('annotation-resolved-toggle')).toHaveCount(0)
})

test('批注附件：选图和粘贴文件后发表，卡片里能看大图', async ({ page }) => {
  await openDocument(page, { session: 'session-visual-plan-doc-anno-attach' })
  await selectText(page, '窄面板')
  await page.getByTestId('selection-comment').click()
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  await page.getByTestId('annotation-draft-file').setInputFiles({ name: '截图.png', mimeType: 'image/png', buffer: png })
  await expect(page.getByTestId('annotation-draft-pending')).toHaveCount(1)
  await page.getByTestId('annotation-draft-input').evaluate((input) => {
    const data = new DataTransfer()
    data.items.add(new File(['a,b'], '数据.csv', { type: 'text/csv' }))
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  })
  await expect(page.getByTestId('annotation-draft-pending')).toHaveCount(2)
  // 只带附件、不写字也能发表。
  await page.getByTestId('annotation-draft-save').click()
  await expect(page.getByTestId('annotation-draft')).toHaveCount(0)
  const list = page.getByTestId('comment-attachments')
  await expect(list.getByRole('link', { name: /数据\.csv/ })).toHaveAttribute('download', '数据.csv')
  await list.getByRole('button', { name: '查看图片 截图.png' }).click()
  await expect(page.getByRole('dialog', { name: '截图.png' })).toBeVisible()
})

for (const theme of ['light', 'dark'] as const) {
  for (const size of Object.keys(VIEWPORTS) as Size[]) {
    test(`截图基线：批注展开 / ${theme} / ${size}`, async ({ page }) => {
      await openDocument(page, { theme, size, session: `session-visual-plan-doc-anno-shot-active-${theme}-${size}` })
      if (size === 'wide') await page.getByTestId('annotation-card-TH1').click()
      else await page.getByTestId('annotation-marker-TH1').click()
      await expect(page.getByTestId('annotation-card-TH1')).toHaveAttribute('data-active', 'true')
      await page.evaluate(() => document.fonts.ready)
      await page.mouse.move(0, 0)
      await expect(page.getByTestId('cowork-panel')).toHaveScreenshot(`annotation-active-${theme}-${size}.png`)
    })

    test(`截图基线：阅读里的建议 / ${theme} / ${size}`, async ({ page }) => {
      await openDocument(page, { theme, size, session: `session-visual-plan-doc-anno-shot-review-${theme}-${size}` })
      await expect(page.getByTestId('suggestion-inline-SG1')).toBeVisible()
      await page.evaluate(() => document.fonts.ready)
      await page.mouse.move(0, 0)
      await expect(page.getByTestId('cowork-panel')).toHaveScreenshot(`suggestion-review-${theme}-${size}.png`)
    })

    test(`截图基线：编辑态 / ${theme} / ${size}`, async ({ page }) => {
      await openDocument(page, { theme, size, session: `session-visual-plan-doc-anno-shot-edit-${theme}-${size}` })
      await page.getByTestId('document-mode-edit').click()
      await page.getByTestId('edit-block-3').click()
      await expect(page.getByTestId('edit-block-active').locator('.cm-content')).toBeVisible()
      await page.evaluate(() => document.fonts.ready)
      await page.mouse.move(0, 0)
      await expect(page.getByTestId('cowork-panel')).toHaveScreenshot(`document-edit-${theme}-${size}.png`)
    })
  }
}
