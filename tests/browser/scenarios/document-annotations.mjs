/**
 * superAgent-on host: the annotation layer over the seeded W1 reading view.
 * Thread cards and suggestions render beside the body, a reply failure shows
 * the Chinese error and retries, asking the topic succeeds, the selection
 * toolbar offers only a comment draft (Escape/cancel close it), a draft with a
 * picked image and a pasted CSV uploads and renders attachments, the
 * suggestions are rejected, accepted individually and accepted together, a
 * stale thread is archived and resolving it moves it to 已解决.
 */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import { BROWSER_PNG_BASE64 } from '../fixtures.mjs'
import {
  activateAnnotation,
  annotationLayout,
  normalizedText,
  openArchive,
  openDocumentViewer,
  rememberNewThreadCard,
  selectText,
  testText,
  waitForRevision,
  waitForSuggestions,
} from './document-shared.mjs'

async function scenarioSeeded(page) {
  await openDocumentViewer(page, 'W1')
  await page.getByTestId('annotated-document').waitFor({ timeout: 15_000 })
  const layout = await annotationLayout(page)
  assert.equal(await page.getByTestId('document-tab').getAttribute('data-suggestions'), '3')
  const summary = page.getByTestId('suggestion-summary')
  await summary.waitFor()
  assert.match(await normalizedText(summary), /建议 3 处/)

  const card = await activateAnnotation(page, 'TH1')
  assert.match(await normalizedText(card), /这句话有点长，拆开更好读。/)
  assert.match(await normalizedText(card), /好，我提一个短一点的版本。/)
  const linked = page.getByTestId('linked-suggestion-SG1')
  await linked.waitFor()
  assert.match(await normalizedText(linked), /让用户一眼看清任务在跑还是在等依赖/)
  // 点击正文空白处：active 清空（点中批注锚点时才设 active）。
  await page.getByTestId('annotated-doc').locator('p').last().click()
  await page.waitForFunction(() => (
    document.querySelector('[data-testid="annotation-card-TH1"]')?.getAttribute('data-active') !== 'true'
  ), null, { timeout: 5_000 })
  await activateAnnotation(page, 'TH1')

  const thumb = card.getByRole('button', { name: '查看图片 截图.png' })
  await thumb.waitFor()
  await thumb.click()
  const dialog = page.getByRole('dialog', { name: '截图.png' })
  await dialog.waitFor()
  await dialog.click()
  await dialog.waitFor({ state: 'detached' })

  if (layout === 'rail') {
    await page.getByTestId('annotation-marker-SG2').waitFor()
    await page.getByTestId('annotation-marker-SG3').waitFor()
  } else {
    await page.getByTestId('suggestion-card-SG2').waitFor()
    await page.getByTestId('suggestion-card-SG3').waitFor()
  }

  // 编辑态的页脚会列出待处理建议数。
  await page.getByTestId('document-mode-edit').click()
  await page.getByTestId('editable-document').waitFor({ timeout: 15_000 })
  assert.equal(await page.getByTestId('document-tab').getAttribute('data-mode'), 'edit')
  assert.match(await normalizedText(page.getByTestId('document-tab')), /主题建议修改 3 处待处理/)
  await page.getByTestId('document-mode-read').click()
  await page.getByTestId('annotated-document').waitFor({ timeout: 15_000 })
}

async function scenarioSourceDrawer(page) {
  await openDocumentViewer(page, 'W1')
  await page.getByTestId('annotated-document').waitFor({ timeout: 15_000 })
  await page.getByTestId('document-mode-source').click()
  await page.getByTestId('document-source').waitFor()
  assert.equal(await page.getByTestId('document-tab').getAttribute('data-mode'), 'source')

  await page.getByTestId('document-thread-count').click()
  const drawer = page.getByTestId('thread-drawer')
  await drawer.waitFor({ timeout: 10_000 })
  await drawer.getByTestId('drawer-thread-TH1').waitFor()
  assert.match(await normalizedText(drawer), /另有 3 处主题建议/)
  await page.getByTestId('document-thread-count').click()
  await drawer.waitFor({ state: 'detached', timeout: 5_000 })

  await page.getByTestId('document-mode-read').click()
  await page.getByTestId('annotated-document').waitFor({ timeout: 15_000 })
  assert.equal(await page.getByTestId('document-tab').getAttribute('data-threads'), 'shown')
}

async function scenarioReplyErrorAndAsk(page) {
  await openDocumentViewer(page, 'W1')
  await page.getByTestId('annotated-document').waitFor({ timeout: 15_000 })
  const card = await activateAnnotation(page, 'TH1')

  let failReply = true
  await page.route('**/api/cowork/annotations/*/replies', async (route) => {
    if (!failReply) return route.continue()
    failReply = false
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'internal', message: '回复接口暂不可用' } }),
    })
  })
  const reply = card.getByTestId('annotation-reply-TH1')
  await reply.fill('再短一点也行')
  await reply.press('Enter')
  const alert = card.locator('[role="alert"]')
  await alert.waitFor({ timeout: 10_000 })
  assert.match(await normalizedText(alert), /服务器内部错误/)
  assert.equal(await reply.inputValue(), '再短一点也行')
  await page.unroute('**/api/cowork/annotations/*/replies')
  await card.getByTestId('annotation-send-TH1').click()
  await page.waitForFunction(() => (
    document.querySelector('[data-testid="annotation-card-TH1"]')?.textContent?.includes('再短一点也行') === true
  ), null, { timeout: 15_000 })
  await page.waitForFunction(() => (
    document.querySelector('[data-testid="annotation-reply-TH1"]')?.value === ''
  ), null, { timeout: 5_000 })
  assert.equal(await card.getByTestId('annotation-reply-TH1').inputValue(), '', '回复成功后清空输入')

  await card.getByTestId('annotation-ask-TH1').click()
  const asked = page.getByTestId('annotation-asked-TH1')
  await asked.waitFor({ timeout: 15_000 })
  assert.match(await normalizedText(asked), /已请主题修改/)
}

async function scenarioDraftCancel(page) {
  await openDocumentViewer(page, 'W1')
  await page.getByTestId('annotated-document').waitFor({ timeout: 15_000 })

  // 选中工具条：Escape 收起工具条。
  await selectText(page, '窄面板')
  await page.getByTestId('selection-toolbar').waitFor()
  await page.getByTestId('annotated-document').evaluate((element) => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  await page.getByTestId('selection-toolbar').waitFor({ state: 'detached', timeout: 5_000 })

  await selectText(page, '窄面板')
  await page.getByTestId('selection-toolbar').waitFor()
  assert.equal(await page.getByTestId('selection-suggest').count(), 0, '工具条不提供建议草稿')
  await page.getByTestId('selection-comment').click()
  await page.getByTestId('annotation-draft').waitFor()
  await page.getByTestId('annotation-draft-cancel').click()
  await page.getByTestId('annotation-draft').waitFor({ state: 'detached', timeout: 5_000 })

  // 批注栏隐藏时开始草稿会重新打开批注栏；Escape 取消草稿。
  await page.getByTestId('document-thread-count').click()
  assert.equal(await page.getByTestId('document-tab').getAttribute('data-threads'), 'hidden')
  await selectText(page, '窄面板')
  await page.getByTestId('selection-toolbar').waitFor()
  await page.getByTestId('selection-comment').click()
  await page.getByTestId('annotation-draft-input').waitFor()
  assert.equal(await page.getByTestId('document-tab').getAttribute('data-threads'), 'shown')
  await page.keyboard.press('Escape')
  await page.getByTestId('annotation-draft').waitFor({ state: 'detached', timeout: 5_000 })
  // 没有草稿和工具条时 Escape 只清掉当前激活的卡片。
  await page.getByTestId('annotated-document').evaluate((element) => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  await page.waitForFunction(() => (
    document.querySelector('[data-testid="annotation-card-TH1"]')?.getAttribute('data-active') !== 'true'
  ), null, { timeout: 5_000 })
}

async function scenarioAttachments(page) {
  await openDocumentViewer(page, 'W1')
  await page.getByTestId('annotated-document').waitFor({ timeout: 15_000 })
  await selectText(page, '列表视图把 Feature 分组')
  await page.getByTestId('selection-toolbar').waitFor()
  await page.getByTestId('selection-comment').click()
  await page.getByTestId('annotation-draft').waitFor()

  const png = Buffer.from(BROWSER_PNG_BASE64, 'base64')
  let failUpload = true
  await page.route('**/api/cowork/documents/W1/attachments', async (route) => {
    if (!failUpload) return route.continue()
    failUpload = false
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'internal', message: '附件接口暂不可用' } }),
    })
  })
  await page.getByTestId('annotation-draft-file').setInputFiles({
    name: '截图.png',
    mimeType: 'image/png',
    buffer: png,
  })
  const draftAlert = page.getByTestId('annotation-draft').locator('[role="alert"]')
  await draftAlert.waitFor({ timeout: 10_000 })
  assert.match(await normalizedText(draftAlert), /服务器内部错误/)
  await page.unroute('**/api/cowork/documents/W1/attachments')
  await page.getByTestId('annotation-draft-file').setInputFiles({
    name: '截图.png',
    mimeType: 'image/png',
    buffer: png,
  })
  await page.getByTestId('annotation-draft-pending').waitFor({ timeout: 10_000 })
  await page.getByTestId('annotation-draft-input').evaluate((input) => {
    const data = new DataTransfer()
    data.items.add(new File(['a,b'], '数据.csv', { type: 'text/csv' }))
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  })
  await page.waitForFunction(() => (
    document.querySelectorAll('[data-testid="annotation-draft-pending"]').length === 2
  ), null, { timeout: 10_000 })
  // 移除一个待发附件后再选一次，清单回到两条。
  await page.getByRole('button', { name: '移除附件 截图.png' }).click()
  await page.waitForFunction(() => (
    document.querySelectorAll('[data-testid="annotation-draft-pending"]').length === 1
  ), null, { timeout: 5_000 })
  await page.getByTestId('annotation-draft-file').setInputFiles({
    name: '截图.png',
    mimeType: 'image/png',
    buffer: png,
  })
  await page.waitForFunction(() => (
    document.querySelectorAll('[data-testid="annotation-draft-pending"]').length === 2
  ), null, { timeout: 10_000 })
  await page.getByTestId('annotation-draft-save').click()
  await page.getByTestId('annotation-draft').waitFor({ state: 'detached', timeout: 15_000 })

  const { card, id } = await rememberNewThreadCard(page)
  assert.equal(await card.getAttribute('data-active'), 'true')
  assert.equal(await testText(page, 'document-thread-count'), '批注 2')

  const link = card.getByRole('link', { name: /数据\.csv/ })
  await link.waitFor({ timeout: 15_000 })
  assert.equal(await link.getAttribute('download'), '数据.csv')
  const thumb = card.getByRole('button', { name: '查看图片 截图.png' })
  await thumb.waitFor()
  await thumb.click()
  const dialog = page.getByRole('dialog', { name: '截图.png' })
  await dialog.waitFor()
  await dialog.click()
  await dialog.waitFor({ state: 'detached' })

  // 解决这条新批注：卡片离开批注栏，进入已解决的批注列表。
  await card.getByTestId(`annotation-resolve-${id}`).click()
  await page.waitForFunction((testId) => document.querySelector(`[data-testid="${testId}"]`) === null, `annotation-card-${id}`, { timeout: 15_000 })
  await openArchive(page)
  const toggle = page.getByTestId('annotation-resolved-toggle')
  await toggle.waitFor({ timeout: 15_000 })
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
  const resolvedCard = page.getByTestId(`annotation-card-${id}`)
  await resolvedCard.waitFor({ timeout: 15_000 })
  await resolvedCard.getByRole('link', { name: /数据\.csv/ }).waitFor()
  assert.equal(await testText(page, 'document-thread-count'), '批注 1')
}

async function scenarioSuggestions(page) {
  await openDocumentViewer(page, 'W1')
  await page.getByTestId('annotated-document').waitFor({ timeout: 15_000 })
  await waitForSuggestions(page, '3')

  const step = page.getByTestId('suggestion-step')
  await step.click()
  await page.getByTestId('annotation-card-TH1').waitFor()
  await step.click()
  await page.getByTestId('suggestion-card-SG2').waitFor()
  await step.click()
  await page.getByTestId('suggestion-card-SG3').waitFor()

  await activateAnnotation(page, 'SG2', 'suggestion')
  await page.getByTestId('suggestion-reject-SG2').click()
  await page.getByTestId('suggestion-card-SG2').waitFor({ state: 'detached', timeout: 15_000 })
  await waitForSuggestions(page, '2')

  await activateAnnotation(page, 'SG3', 'suggestion')
  await page.getByTestId('suggestion-accept-SG3').click()
  await waitForRevision(page, 'r2')
  await waitForSuggestions(page, '1')

  await page.getByTestId('suggestion-accept-all').click()
  await waitForRevision(page, 'r3')
  await waitForSuggestions(page, '0')
  assert.equal(await page.getByTestId('suggestion-summary').count(), 0)

  await openArchive(page)
  const stale = page.getByTestId('annotation-stale')
  await stale.waitFor({ timeout: 15_000 })
  assert.match(await normalizedText(stale), /找不到原文的批注（1）/)
  assert.match(await normalizedText(stale), /原文已改动/)
  await stale.getByTestId('annotation-card-TH1').waitFor()
  assert.equal(await testText(page, 'document-revision'), 'r3')
}

export async function runDocumentAnnotations(page) {
  await check('seeded thread cards, suggestions and the image attachment render beside the body', () => scenarioSeeded(page))
  await check('source mode opens the thread drawer with the pending suggestion note', () => scenarioSourceDrawer(page))
  await check('a failed reply keeps the input with a Chinese error and retries; asking the topic records it', () => scenarioReplyErrorAndAsk(page))
  await check('the selection toolbar offers only a comment draft and cancel or Escape closes it', () => scenarioDraftCancel(page))
  await check('a draft with a picked image and pasted CSV uploads, posts and previews the attachments', () => scenarioAttachments(page))
  await check('reject, accept and accept-all suggestions bump the revision and archive the stale thread', () => scenarioSuggestions(page))
}
