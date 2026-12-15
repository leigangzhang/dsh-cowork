/** Shared helpers for the real-host work-item (document) journeys. */
import assert from 'node:assert/strict'
import { ensurePlanPanel } from './plan-shared.mjs'
import { createSessionIn, engageSession } from './shared.mjs'

/**
 * Pages that already hold the one plan workspace session a lane needs. This is
 * page setup shared by every document journey, never scenario data: a targeted
 * run starts its own session, a full lane reuses the one already open.
 */
const startedSessions = new WeakSet()

/** One session in the plan workspace so the panel holds a fresh snapshot with tasks. */
export async function startDocumentSession(page, fixtures) {
  if (startedSessions.has(page)) return
  await createSessionIn(page, fixtures.primaryWorkspaceId, 'plan-repo')
  await engageSession(page, '工作项会话开始')
  await ensurePlanPanel(page)
  startedSessions.add(page)
}

/** Normalize one element's visible text for stable assertions. */
export async function normalizedText(locator) {
  return (await locator.innerText()).replace(/\s+/g, ' ').trim()
}

/** Normalized text of one test id. */
export async function testText(page, testId) {
  return normalizedText(page.getByTestId(testId))
}

/** Open the 工作项 tab and make sure the list (not the viewer) is showing. */
export async function openDocumentsList(page) {
  const panel = page.getByTestId('cowork-panel')
  if (!(await panel.isVisible().catch(() => false))) await ensurePlanPanel(page)
  await page.getByTestId('panel-tab-documents').click()
  await page.waitForFunction(() => (
    document.querySelector('[data-testid="document-list"]') !== null
    || document.querySelector('[data-testid="document-tab"]') !== null
    || document.querySelector('[data-testid="document-viewer-state"]') !== null
  ), null, { timeout: 15_000 })
  const back = page.getByTestId('document-back')
  if (await back.isVisible().catch(() => false)) await back.click()
  const editBack = page.getByRole('button', { name: '返回工作项列表' })
  if (await editBack.isVisible().catch(() => false)) await editBack.click()
  const list = page.getByTestId('document-list')
  await list.waitFor({ timeout: 15_000 })
  return list
}

/** Open one seeded document row and wait for its viewer. */
export async function openDocumentViewer(page, documentId) {
  await openDocumentsList(page)
  await page.getByTestId(`document-row-${documentId}`).click()
  await page.getByTestId('document-tab').waitFor({ timeout: 15_000 })
}

/** The annotation layout of the reading view (`gutter` or `rail`). */
export async function annotationLayout(page) {
  const doc = page.getByTestId('annotated-document')
  await doc.waitFor({ timeout: 15_000 })
  return doc.getAttribute('data-layout')
}

/** The revision number the tab header currently shows. */
export async function currentRevision(page) {
  const label = await testText(page, 'document-revision')
  const match = /^r(\d+)$/.exec(label)
  assert.ok(match !== null, `unexpected revision label: ${label}`)
  return Number(match[1])
}

/** Wait until the revision label shows the expected `rN`. */
export async function waitForRevision(page, expected) {
  await page.waitForFunction((value) => (
    document.querySelector('[data-testid="document-revision"]')?.textContent?.trim() === value
  ), expected, { timeout: 15_000 })
}

/** Wait until the tab header reports the expected pending-suggestion count. */
export async function waitForSuggestions(page, expected) {
  await page.waitForFunction((value) => (
    document.querySelector('[data-testid="document-tab"]')?.getAttribute('data-suggestions') === value
  ), expected, { timeout: 15_000 })
}

/**
 * Make one annotation card visible and active. In the rail layout the card is
 * not mounted until its marker is clicked; in the gutter layout it is visible
 * and needs a click to become active.
 */
export async function activateAnnotation(page, id, kind = 'thread') {
  const testId = kind === 'suggestion' ? `suggestion-card-${id}` : `annotation-card-${id}`
  const card = page.getByTestId(testId)
  if (!(await card.isVisible().catch(() => false))) {
    const marker = page.getByTestId(`annotation-marker-${id}`)
    if (await marker.isVisible().catch(() => false)) await marker.click()
  }
  await card.waitFor({ state: 'visible', timeout: 10_000 })
  if (await card.getAttribute('data-active') !== 'true') {
    await clickCardBody(card)
    await page.waitForFunction((selector) => (
      document.querySelector(`[data-testid="${selector}"]`)?.getAttribute('data-active') === 'true'
    ), testId, { timeout: 5_000 })
  }
  return card
}

/** Click a non-interactive part of a card so the click bubbles to its frame. */
export async function clickCardBody(card) {
  const target = card.locator('.cwl-anno-thread-head, .cwl-anno-body, .cwl-anno-diff, .cwl-anno-comment-head').first()
  await target.click()
}

/** Reveal the stale/resolved archive in the rail layout (the gutter always shows it). */
export async function openArchive(page) {
  const stale = page.getByTestId('annotation-stale')
  const resolved = page.getByTestId('annotation-resolved')
  const hidden = !(await stale.isVisible().catch(() => false)) && !(await resolved.isVisible().catch(() => false))
  const marker = page.getByTestId('annotation-archive-marker')
  if (hidden && await marker.isVisible().catch(() => false)) await marker.click()
}

/** Select one text range inside the reading body and fire the layer's selection read. */
export async function selectText(page, needle) {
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

/** The created card with the CSV attachment, optionally narrowed by its comment text. */
export async function rememberNewThreadCard(page, text = null) {
  const withAttachment = page.locator('[data-testid^="annotation-card-"]').filter({
    has: page.locator('a[download="数据.csv"]'),
  })
  const card = (text === null ? withAttachment : withAttachment.filter({ hasText: text })).first()
  await card.waitFor({ timeout: 15_000 })
  const testId = await card.getAttribute('data-testid')
  assert.ok(testId !== null && testId.startsWith('annotation-card-'))
  return { card, id: testId.slice('annotation-card-'.length) }
}

/** Open the seeded W1 document through the plan page's open-document entry. */
export async function openFromPlanList(page, { clickListTab = true } = {}) {
  await page.getByTestId('panel-tab-plan').click()
  await page.getByTestId('plan-views').waitFor({ timeout: 15_000 })
  if (clickListTab) await page.getByTestId('plan-view-tab-list').click()
  await page.getByTestId('plan-list').waitFor({ timeout: 15_000 })
  await page.getByTestId('plan-list-task-T4').hover()
  await page.getByTestId('plan-open-document-T4').click()
  await page.getByTestId('document-tab').waitFor({ timeout: 15_000 })
}

/** Open a card's screenshot thumbnail, then dismiss the preview dialog. */
export async function openScreenshotPreview(page, card) {
  const thumb = card.getByRole('button', { name: '查看图片 截图.png' })
  await thumb.waitFor()
  await thumb.click()
  const dialog = page.getByRole('dialog', { name: '截图.png' })
  await dialog.waitFor()
  await dialog.click()
  await dialog.waitFor({ state: 'detached' })
}

/** Expand the resolved archive so a moved card is visible. */
export async function revealResolved(page) {
  await openArchive(page)
  const toggle = page.getByTestId('annotation-resolved-toggle')
  await toggle.waitFor({ timeout: 15_000 })
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
}

/** Wait for a pending-seam document open and assert the viewer path. */
export async function waitForDocumentPath(page, path) {
  await page.getByTestId('panel-tab-documents').waitFor({ timeout: 10_000 })
  await page.getByTestId('document-tab').waitFor({ timeout: 15_000 })
  assert.equal(await page.getByTestId('document-path').innerText(), path)
}
