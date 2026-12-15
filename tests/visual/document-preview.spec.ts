/**
 * In-reading suggestion previews (P7, migrated from the lab
 * `document-preview.spec.ts`): once a preview is written into the body DOM, the
 * accepted revision must still render the same plain text as its source.
 *
 * W1 carries SG1 (inline, under TH1), SG2 (inline, standalone) and SG3 (block
 * insert, standalone). Each test accepts one preview first, checks the others
 * survive without duplicated/leftover fragments, then accepts the rest and
 * compares the reading body (preview nodes removed) with the source view.
 */
import { expect, test, type Page } from '@playwright/test'
import MarkdownIt, { type Token } from 'markdown-it'

const MARKDOWN = new MarkdownIt({ html: false })

/** Same plain-text walk as `src/client/document/markdown-text.tsx`: token order, no block separators. */
function renderedPlainText(source: string): string {
  const out: string[] = []
  const walk = (tokens: readonly Token[]): void => {
    for (const token of tokens) {
      if (token.type === 'inline') {
        walk(token.children ?? [])
      } else if (token.type === 'text' || token.type === 'code_inline' || token.type === 'fence' || token.type === 'code_block') {
        out.push(token.content)
      } else if (token.type === 'softbreak') {
        out.push(' ')
      } else if (token.type === 'image') {
        out.push(token.content === '' ? '（图片）' : `（图片：${token.content}）`)
      } else if (token.type === 'html_block' || token.type === 'html_inline') {
        out.push(token.content)
      }
    }
  }
  walk(MARKDOWN.parse(source, {}))
  return out.join('')
}

async function openW1(page: Page, session: string): Promise<void> {
  // 884 的侧栏等于设计稿宽度，批注贴在正文旁（不是窄栏标记轨）。
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.clock.setFixedTime(new Date('2026-12-05T09:16:00.000Z'))
  await page.goto(`/?session=${session}&sidebar=884`)
  await expect(page.getByTestId('cowork-panel')).toBeVisible()
  await page.getByTestId('panel-tab-documents').click()
  await expect(page.getByTestId('document-list')).toHaveAttribute('data-loaded', 'true')
  await page.getByTestId('document-row-W1').click()
  await expect(page.getByTestId('document-tab')).toBeVisible()
  await expect(page.getByTestId('annotated-document')).toBeVisible()
}

/** Reading body text without the preview nodes and the selection toolbar. */
async function readDocText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const doc = document.querySelector('[data-testid="annotated-doc"]')
    if (doc === null) throw new Error('没有正文')
    const clone = doc.cloneNode(true) as Element
    clone.querySelectorAll('.cwl-anno-ins-inline, .cwl-anno-ins-block, .cwl-anno-toolbar').forEach((el) => el.remove())
    return clone.textContent ?? ''
  })
}

/** Switch to the source view, read the numbered lines, then switch back to reading. */
async function readSource(page: Page): Promise<string> {
  await page.getByTestId('document-mode-source').click()
  await expect(page.getByTestId('document-source')).toBeVisible()
  const lines = await page.locator('.cwl-document-source-line code').allTextContents()
  const source = lines.map((line) => (line === ' ' ? '' : line)).join('\n')
  await page.getByTestId('document-mode-read').click()
  await expect(page.getByTestId('annotated-document')).toBeVisible()
  return source
}

/** Reading body = rendered current source; capture the body before switching modes. */
async function expectDocMatchesSource(page: Page): Promise<void> {
  const text = await readDocText(page)
  const source = await readSource(page)
  expect(renderedPlainText(source)).toBe(text)
}

/** Accept one suggestion card; the active card is the only one with accept buttons. */
async function accept(page: Page, cardTestId: string, acceptTestId: string, revision: string): Promise<void> {
  const card = page.getByTestId(cardTestId)
  await expect(card).toBeVisible()
  if (await card.getAttribute('data-active') !== 'true') await card.click()
  await expect(card).toHaveAttribute('data-active', 'true')
  await page.getByTestId(acceptTestId).click()
  await expect(page.getByTestId('document-revision')).toHaveText(revision)
}

async function expectNoErrors(pageErrors: readonly string[], consoleErrors: readonly string[]): Promise<void> {
  expect(pageErrors).toEqual([])
  expect(consoleErrors).toEqual([])
}

test('建议预览：先接受行内替换，整块预览保留且正文与源码一致', async ({ page }) => {
  const pageErrors: string[] = []
  const consoleErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  await openW1(page, 'session-visual-plan-doc-preview-inline')

  const block = page.getByTestId('suggestion-block-SG3')
  const inline = page.getByTestId('suggestion-inline-SG2')
  await expect(block).toHaveCount(1)
  await expect(inline).toHaveCount(1)
  await expect(block).toHaveText('列表视图的计数全部来自同一次投影。')
  await expect(inline).toHaveText('默认展示当前计划，不额外选择视图')

  await accept(page, 'suggestion-card-SG2', 'suggestion-accept-SG2', 'r2')
  await expect(inline).toHaveCount(0)
  await expect(block).toHaveCount(1)
  await expect(block).toHaveText('列表视图的计数全部来自同一次投影。')
  await expect(page.getByTestId('suggestion-inline-SG1')).toHaveCount(1)
  await expectDocMatchesSource(page)

  await accept(page, 'suggestion-card-SG3', 'suggestion-accept-SG3', 'r3')
  await expect(block).toHaveCount(0)
  await expect(page.getByTestId('suggestion-inline-SG1')).toHaveCount(1)
  await expectDocMatchesSource(page)

  await accept(page, 'annotation-card-TH1', 'suggestion-accept-SG1', 'r4')
  await expect(page.locator('.cwl-anno-ins-inline, .cwl-anno-ins-block')).toHaveCount(0)
  await expectDocMatchesSource(page)
  await expectNoErrors(pageErrors, consoleErrors)
})

test('建议预览：先接受整块新增，行内预览保留且正文与源码一致', async ({ page }) => {
  const pageErrors: string[] = []
  const consoleErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  await openW1(page, 'session-visual-plan-doc-preview-block')

  const block = page.getByTestId('suggestion-block-SG3')
  const inline = page.getByTestId('suggestion-inline-SG2')
  await expect(block).toHaveCount(1)
  await expect(inline).toHaveCount(1)
  await expect(block).toHaveText('列表视图的计数全部来自同一次投影。')
  await expect(inline).toHaveText('默认展示当前计划，不额外选择视图')

  await accept(page, 'suggestion-card-SG3', 'suggestion-accept-SG3', 'r2')
  await expect(block).toHaveCount(0)
  await expect(inline).toHaveCount(1)
  await expect(inline).toHaveText('默认展示当前计划，不额外选择视图')
  await expect(page.getByTestId('suggestion-inline-SG1')).toHaveCount(1)
  await expectDocMatchesSource(page)

  await accept(page, 'suggestion-card-SG2', 'suggestion-accept-SG2', 'r3')
  await expect(inline).toHaveCount(0)
  await expect(page.getByTestId('suggestion-inline-SG1')).toHaveCount(1)
  await expectDocMatchesSource(page)

  await accept(page, 'annotation-card-TH1', 'suggestion-accept-SG1', 'r4')
  await expect(page.locator('.cwl-anno-ins-inline, .cwl-anno-ins-block')).toHaveCount(0)
  await expectDocMatchesSource(page)
  await expectNoErrors(pageErrors, consoleErrors)
})
