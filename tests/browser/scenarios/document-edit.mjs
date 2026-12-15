/**
 * superAgent-on host: the work-item edit mode loads the lazily served
 * CodeMirror chunk, keeps a single block editor, drives the Markdown toolbar
 * and paragraph-style menu, cancels with Escape, saves a block with Mod-Enter
 * (revision + 1) and relocates the open attachment thread (位置已更新).
 */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import {
  activateAnnotation,
  currentRevision,
  normalizedText,
  openDocumentViewer,
  rememberNewThreadCard,
  selectText,
  startDocumentSession,
  waitForRevision,
} from './document-shared.mjs'

const FORMATS = ['bold', 'italic', 'strike', 'code', 'link', 'bullet', 'ordered', 'task', 'quote', 'image', 'codeblock', 'table', 'divider']

async function enterEditMode(page) {
  await page.getByTestId('document-mode-edit').click()
  await page.getByTestId('document-tab').waitFor({ timeout: 15_000 })
  assert.equal(await page.getByTestId('document-tab').getAttribute('data-mode'), 'edit')
  await page.getByTestId('editable-document').waitFor({ timeout: 15_000 })
}

async function openEditMode(page) {
  await openDocumentViewer(page, 'W1')
  await enterEditMode(page)
}

/** Create this journey's own attachment thread on the edited paragraph and return its id. */
async function createAttachmentThread(page) {
  await selectText(page, '列表视图把 Feature 分组')
  await page.getByTestId('selection-toolbar').waitFor()
  await page.getByTestId('selection-comment').click()
  await page.getByTestId('annotation-draft').waitFor()
  await page.getByTestId('annotation-draft-input').fill('编辑后位置应更新')
  await page.getByTestId('annotation-draft-file').setInputFiles({
    name: '数据.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('a,b\n', 'utf8'),
  })
  await page.getByTestId('annotation-draft-pending').waitFor({ timeout: 10_000 })
  await page.getByTestId('annotation-draft-save').click()
  await page.getByTestId('annotation-draft').waitFor({ state: 'detached', timeout: 15_000 })
  const { id } = await rememberNewThreadCard(page, '编辑后位置应更新')
  return id
}

async function openBlock(page, line) {
  await page.getByTestId(`edit-block-${line}`).click()
  const editor = page.getByTestId('block-editor')
  await editor.waitFor({ timeout: 15_000 })
  assert.equal(await editor.getAttribute('data-line-start'), String(line))
  await page.getByTestId('block-editor-input').waitFor({ timeout: 15_000 })
  return editor
}

async function scenarioEditDrawer(page) {
  await openEditMode(page)
  await page.getByTestId('document-thread-count').click()
  const drawer = page.getByTestId('thread-drawer')
  await drawer.waitFor({ timeout: 10_000 })
  const card = drawer.getByTestId('drawer-thread-TH1')
  await card.waitFor({ timeout: 10_000 })

  const chooserPromise = page.waitForEvent('filechooser', { timeout: 10_000 })
  await card.getByTestId('edit-reply-attach').click()
  const chooser = await chooserPromise
  await chooser.setFiles({ name: '抽屉说明.md', mimeType: 'text/markdown', buffer: Buffer.from('# 抽屉说明\n', 'utf8') })
  await card.getByTestId('edit-reply-pending').waitFor({ timeout: 10_000 })
  const reply = card.locator('textarea.cwl-edit-reply-input')
  await reply.fill('抽屉里回复')

  let failDrawerReply = true
  await page.route('**/api/cowork/annotations/*/replies', async (route) => {
    if (!failDrawerReply) return route.continue()
    failDrawerReply = false
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'internal', message: '回复接口暂不可用' } }),
    })
  })
  await reply.press('Enter')
  const drawerError = card.locator('[role="alert"]')
  await drawerError.waitFor({ timeout: 10_000 })
  assert.match(await normalizedText(drawerError), /服务器内部错误/)
  assert.equal(await reply.inputValue(), '抽屉里回复')
  await page.unroute('**/api/cowork/annotations/*/replies')
  await reply.press('Enter')
  await page.waitForFunction(() => (
    document.querySelector('[data-testid="drawer-thread-TH1"]')?.textContent?.includes('抽屉里回复') === true
  ), null, { timeout: 15_000 })
  await card.getByRole('link', { name: /抽屉说明\.md/ }).waitFor({ timeout: 10_000 })
  await page.waitForFunction(() => (
    document.querySelector('textarea.cwl-edit-reply-input')?.value === ''
  ), null, { timeout: 5_000 })
  assert.equal(await reply.inputValue(), '')

  await card.getByTestId('drawer-resolve-TH1').click()
  await card.waitFor({ state: 'detached', timeout: 15_000 })
  await drawer.getByText('没有未解决的批注。').waitFor({ timeout: 10_000 })
  await page.getByTestId('document-thread-count').click()
  await drawer.waitFor({ state: 'detached', timeout: 5_000 })
}

async function scenarioToolbarAndCancel(page) {
  await openEditMode(page)
  const revision = await currentRevision(page)
  await openBlock(page, 3)

  // 已有编辑器时点别的块不会开第二个。
  await page.getByTestId('edit-block-5').click()
  assert.equal(await page.getByTestId('block-editor').count(), 1)
  assert.equal(await page.getByTestId('block-editor').getAttribute('data-line-start'), '3')

  // 段落样式下拉：选标题 3，再打开后点外部按钮用失焦关闭。
  await page.getByTestId('block-format-heading').click()
  await page.getByTestId('block-style-3').click()
  assert.match(await page.getByTestId('block-format-heading').innerText(), /标题 3/)
  assert.match(await page.getByTestId('block-editor-input').innerText(), /### /)
  await page.getByTestId('block-format-heading').click()
  await page.getByTestId('block-style-0').waitFor()
  await page.getByTestId('block-format-heading').press('Escape')
  await page.getByTestId('block-style-0').waitFor({ state: 'detached', timeout: 5_000 })
  await page.getByTestId('block-format-bold').click()

  for (const format of FORMATS) await page.getByTestId(`block-format-${format}`).click()
  assert.equal(await page.getByTestId('block-editor').count(), 1)

  await page.getByTestId('block-cancel').click()
  await page.getByTestId('block-editor').waitFor({ state: 'detached', timeout: 5_000 })
  assert.equal(await currentRevision(page), revision)
  assert.equal(await page.getByTestId('edit-block-3').locator('h3').count(), 0)
}

async function scenarioCancelAndSave(page) {
  await openDocumentViewer(page, 'W1')
  await page.getByTestId('annotated-document').waitFor({ timeout: 15_000 })
  const threadId = await createAttachmentThread(page)
  await enterEditMode(page)
  const revision = await currentRevision(page)
  // 块也可以用键盘 Enter 进入编辑。
  await page.getByTestId('edit-block-3').focus()
  await page.keyboard.press('Enter')
  await page.getByTestId('block-editor').waitFor({ timeout: 15_000 })
  await page.getByTestId('block-editor-input').waitFor({ timeout: 15_000 })

  await page.getByTestId('block-editor-input').click()
  await page.keyboard.type('不应保存')
  await page.getByTestId('block-editor-dirty').waitFor({ timeout: 5_000 })
  await page.keyboard.press('Escape')
  await page.getByTestId('block-editor').waitFor({ state: 'detached', timeout: 5_000 })
  assert.equal(await currentRevision(page), revision)
  assert.equal(await page.getByText('不应保存').count(), 0)

  await openBlock(page, 3)
  const input = page.getByTestId('block-editor-input')
  await input.click()
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.type('注意：')

  let failRevise = true
  await page.route('**/api/cowork/documents/W1/revise', async (route) => {
    if (!failRevise) return route.continue()
    failRevise = false
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'internal', message: '保存接口暂不可用' } }),
    })
  })
  await page.keyboard.press('ControlOrMeta+Enter')
  const saveError = page.getByTestId('edit-block-active').locator('[role="alert"]')
  await saveError.waitFor({ timeout: 15_000 })
  assert.match(await normalizedText(saveError), /服务器内部错误/)
  assert.equal(await currentRevision(page), revision)
  await page.unroute('**/api/cowork/documents/W1/revise')
  await page.getByTestId('block-editor-input').click()
  await page.keyboard.press('ControlOrMeta+Enter')
  await page.getByTestId('edit-block-active').waitFor({ state: 'detached', timeout: 15_000 })
  await waitForRevision(page, `r${revision + 1}`)
  assert.match(await page.getByTestId('edit-block-3').innerText(), /注意：列表视图把 Feature 分组/)

  await page.getByTestId('document-mode-read').click()
  await page.getByTestId('annotated-document').waitFor({ timeout: 15_000 })
  const card = await activateAnnotation(page, threadId)
  await card.getByTestId(`annotation-moved-${threadId}`).waitFor({ timeout: 15_000 })
  await card.locator('a[download="数据.csv"]').waitFor()
}

export async function runDocumentEdit(page, fixtures) {
  await startDocumentSession(page, fixtures)
  await check('the edit-mode thread drawer replies with an attachment and resolves the thread', () => scenarioEditDrawer(page))
  await check('the edit toolbar loads CodeMirror, keeps one editor, applies formats and cancels', () => scenarioToolbarAndCancel(page))
  await check('Escape cancels a dirty block and Mod-Enter saves it, bumping the revision and relocating the thread', () => scenarioCancelAndSave(page))
}
