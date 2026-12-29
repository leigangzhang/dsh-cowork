/** Work-item interaction journeys: keyboard, narrow layout, paging, rebind, and attachment evidence. */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import {
  BROWSER_ARTIFACT,
  BROWSER_ATTACHMENT_ARTIFACT,
  BROWSER_ATTACHMENTS,
  BROWSER_ATTACHMENT_TEXT_HEAD,
  BROWSER_EMPTY_ARTIFACT,
  BROWSER_SPEC_PATH,
  seedAttachmentArtifacts,
} from '../fixtures.mjs'
import {
  artifactCard,
  assertPreviewCoversViewport,
  assertRing,
  assertTabbable,
  composerSeat,
  attachmentRow,
  backToRailList,
  backToTopicTab,
  enterThreadSession,
  openAttachmentsTab,
  openRail,
  openWorkItemTab,
  openWorkItemViewer,
  outlineOf,
  previewMetrics,
  refreshViewer,
  waitForCommentsPage,
  waitForFocusIdentity,
  waitForPost,
  waitForPreviewImage,
  waitForOverview,
  ensurePanel,
} from './shared.mjs'
import { REBOUND_PATH, REBOUND_SPEC, pagedComments } from './work-item-support.mjs'

/**
 * Keyboard and focus: the line list, thread cards, and pins are operable from
 * the keyboard with a visible ring, and Escape closes overlays without sending.
 */
async function scenarioWorkItemKeyboard(page) {
  await openWorkItemTab(page)
  await openWorkItemViewer(page)
  await openRail(page)

  // Toolbar buttons, thread cards, and block pins all sit in the tab order.
  const tabbable = await page.evaluate(() => {
    const read = (selector) => Array.from(document.querySelectorAll(selector)).map(element => element.tabIndex)
    return {
      tabs: read('[data-testid="cwi-view-tab"]'),
      railToggle: read('[data-testid="cwi-rail-toggle"]'),
      cards: read('[data-testid="cwi-thread"]'),
      pins: read('[data-testid="cwi-md-pin"]'),
    }
  })
  assertTabbable(tabbable.tabs, 'view tabs')
  assertTabbable(tabbable.railToggle, 'rail toggle')
  assertTabbable(tabbable.cards, 'thread cards')
  assertTabbable(tabbable.pins, 'block pins')
  assert.equal(await page.getByTestId('cwi-md-pin').first().evaluate(element => element.tagName), 'BUTTON')
  // Reading mode is flow content: the annotated lines are not focusable rows.
  assert.equal(await page.locator('[data-testid="cwi-line"]').count(), 0)

  // Focus is visible as a ring, not only as a colour change, for the toolbar,
  // a thread card, and a block pin. Tab into each one so :focus-visible applies.
  await page.getByTestId('cwi-more').focus()
  await page.keyboard.press('Tab')
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'cwi-view-tab')
  assertRing(await outlineOf(page.getByTestId('cwi-view-tab').first()), 'a focused toolbar tab')

  await page.getByTestId('cwi-thread').first().focus()
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Tab')
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'cwi-thread')
  assertRing(await outlineOf(page.getByTestId('cwi-thread').first()), 'a focused thread card')

  // Tab from the last toolbar control into the document until the block pin
  // takes focus; the pin must paint the same ring.
  await page.getByTestId('cwi-rail-toggle').focus()
  let pinFocused = false
  for (let step = 0; step < 40 && !pinFocused; step += 1) {
    await page.keyboard.press('Tab')
    pinFocused = await page.evaluate(() => document.activeElement?.getAttribute('data-testid') === 'cwi-md-pin')
  }
  assert.equal(pinFocused, true, 'a block pin must be reachable with Tab')
  assertRing(await outlineOf(page.getByTestId('cwi-md-pin').first()), 'a focused block pin')

  // A card selects itself with Enter; a pin opens the thread it numbers.
  const card = page.getByTestId('cwi-thread').first()
  await card.focus()
  await page.keyboard.press('Enter')
  assert.equal(await card.getAttribute('data-selected'), 'true')
  const pin = page.getByTestId('cwi-md-pin').first()
  await pin.focus()
  await page.keyboard.press('Enter')
  assert.equal(await page.locator('[data-testid="cwi-thread"][data-selected="true"]').count(), 1)

  // Escape closes the overflow menu and never submits the composer draft.
  await page.getByTestId('cwi-more').click()
  await page.getByTestId('cwi-menu').waitFor({ timeout: 5_000 })
  await page.keyboard.press('Escape')
  await page.getByTestId('cwi-menu').waitFor({ state: 'detached', timeout: 5_000 })
  const threadCount = await page.locator('[data-testid="cwi-thread"]').count()
  await page.getByTestId('cwi-composer').fill('Escape 不应该发送这条批注')
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('[data-testid="cwi-thread"]').count(), threadCount)
  assert.equal(await page.getByTestId('cwi-composer').inputValue(), 'Escape 不应该发送这条批注')
  await page.getByTestId('cwi-composer').fill('')
  await page.getByTestId('cwi-back').click()
  await backToTopicTab(page)
}

/**
 * The narrow layout: the rail list is one column, the viewer body one column,
 * and the comment rail is a drawer that Escape, its close button, and the
 * backdrop all dismiss without horizontal overflow.
 */
async function scenarioWorkItemNarrow(page) {
  await page.setViewportSize({ width: 820, height: 900 })
  try {
    await openWorkItemTab(page)
    // The tab activation can replace the list frame between the readiness wait
    // and the read (a detached element reports empty computed styles), so poll
    // the connected, styled frame instead of taking one sample.
    const layoutHandle = await page.waitForFunction(() => {
      const element = document.querySelector('[data-testid="cwi-list"]')
      if (element === null || !element.isConnected) return null
      const style = getComputedStyle(element)
      if (style.flexDirection === '') return null
      return { direction: style.flexDirection, overflow: element.scrollWidth - element.clientWidth }
    }, undefined, { timeout: 10_000 })
    const listLayout = await layoutHandle.jsonValue()
    assert.equal(listLayout.direction, 'column', 'the rail list must stay a single column')
    assert.ok(listLayout.overflow <= 1, `the rail list overflows horizontally by ${listLayout.overflow}px`)

    await openWorkItemViewer(page)
    const rail = page.getByTestId('cwi-rail')
    assert.equal(await rail.getAttribute('data-drawer'), 'true')
    assert.equal(await rail.isHidden(), true, 'the narrow drawer also starts collapsed')
    const bodyDirection = await page.locator('.cwi-body').evaluate(element => getComputedStyle(element).flexDirection)
    assert.equal(bodyDirection, 'column')
    await openRail(page)
    const railBox = await rail.boundingBox()
    assert.notEqual(railBox, null)
    assert.ok(railBox.x >= 0 && railBox.x + railBox.width <= 821, 'the drawer must stay inside the viewport')
    assert.equal(await page.getByTestId('cwi-rail-backdrop').count(), 1)
    // A drawer keeps the sheet width: the resize grip is a wide-layout control.
    assert.equal(await page.getByTestId('cwi-rail-grip').count(), 0)

    // Escape closes the drawer and returns focus to its toggle.
    await page.keyboard.press('Escape')
    assert.equal(await page.getByTestId('cwi-rail').isHidden(), true)
    assert.equal(await page.getByTestId('cwi-rail-backdrop').count(), 0)
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'cwi-rail-toggle')

    // Reopen, then close with the drawer's own button.
    await page.getByTestId('cwi-rail-toggle').click()
    await page.getByTestId('cwi-rail').waitFor({ timeout: 5_000 })
    assert.equal(await page.getByTestId('cwi-rail-close').count(), 1)
    await page.getByTestId('cwi-rail-close').click()
    assert.equal(await page.getByTestId('cwi-rail').isHidden(), true)

    // Reopen, then dismiss with the backdrop.
    await page.getByTestId('cwi-rail-toggle').click()
    await page.getByTestId('cwi-rail-backdrop').waitFor({ timeout: 5_000 })
    // The drawer covers the lower part of the body; dismiss by the free area above it.
    await page.getByTestId('cwi-rail-backdrop').click({ position: { x: 8, y: 8 } })
    assert.equal(await page.getByTestId('cwi-rail').isHidden(), true)

    // The desktop and tablet tiers: the reading column and its scroll
    // containers stay inside the viewport at 1024 and 768.
    for (const width of [1024, 768]) {
      await page.setViewportSize({ width, height: 900 })
      await page.getByTestId('cwi-viewer').waitFor({ timeout: 5_000 })
      const tier = await page.evaluate(() => {
        const viewer = document.querySelector('[data-testid="cwi-viewer"]')
        return {
          document: document.documentElement.scrollWidth - window.innerWidth,
          viewer: viewer === null ? 0 : viewer.scrollWidth - viewer.clientWidth,
        }
      })
      assert.ok(tier.document <= 1, `the ${width}px page overflows horizontally by ${tier.document}px`)
      assert.ok(tier.viewer <= 1, `the ${width}px viewer overflows horizontally by ${tier.viewer}px`)
    }
    await page.setViewportSize({ width: 820, height: 900 })
    await page.getByTestId('cwi-viewer').waitFor({ timeout: 5_000 })

    // Nothing on the viewer surface overflows horizontally at this width.
    const overflow = await page.evaluate(() => {
      const viewer = document.querySelector('[data-testid="cwi-viewer"]')
      return {
        document: document.documentElement.scrollWidth - window.innerWidth,
        viewer: viewer === null ? 0 : viewer.scrollWidth - viewer.clientWidth,
      }
    })
    assert.ok(overflow.document <= 1, `the page overflows horizontally by ${overflow.document}px`)
    assert.ok(overflow.viewer <= 1, `the viewer overflows horizontally by ${overflow.viewer}px`)

    // The 390 px tier: no horizontal overflow, a visible footer, no composer,
    // and the rail still starts collapsed.
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByTestId('cwi-viewer').waitFor({ timeout: 5_000 })
    const layout = await page.waitForFunction(() => {
      const viewer = document.querySelector('[data-testid="cwi-viewer"]')
      const footer = document.querySelector('[data-testid="cwi-viewer-footer"]')
      if (viewer === null || footer === null) return null
      const scroller = viewer.closest('[data-conversation-scroll]')
      const height = getComputedStyle(viewer).getPropertyValue('--dsh-conversation-viewport-height')
      // DSH 0.4 publishes the new scrollport height asynchronously after a resize.
      if (scroller !== null && height !== '' && Number.parseFloat(height) !== scroller.clientHeight) return null
      return {
        document: document.documentElement.scrollWidth - window.innerWidth,
        viewer: viewer.scrollWidth - viewer.clientWidth,
        footerVisible: footer.getBoundingClientRect().bottom <= window.innerHeight + 1,
      }
    }, undefined, { timeout: 5_000 })
    const small = await layout.jsonValue()
    assert.ok(small.document <= 1, `the 390 px page overflows horizontally by ${small.document}px`)
    assert.ok(small.viewer <= 1, `the 390 px viewer overflows horizontally by ${small.viewer}px`)
    assert.equal(small.footerVisible, true, 'the footer is not clipped at 390 px')
    assert.equal(await composerSeat(page).evaluate(element => getComputedStyle(element).display), 'none')
    // The right sidebar is not the subject of this tier; restore a width where
    // the panel is reachable before leaving the viewer.
    await page.setViewportSize({ width: 820, height: 900 })
    await page.getByTestId('cwi-back').click()
    await backToTopicTab(page)
  } finally {
    await page.setViewportSize({ width: 1440, height: 1000 })
  }
}

/**
 * Backward comment paging: the rail offers "load older", requests the page
 * before the earliest loaded event with the same 200-row limit, dedupes an
 * overlapping row, keeps the selected thread, and hides the entry on an empty
 * page instead of pretending there is more.
 */
async function scenarioWorkItemPaging(page) {
  let olderFailures = 0
  await page.route('**/api/cowork.artifact.events*', route => route.abort())
  await page.route('**/api/cowork.artifact.comments*', async (route) => {
    const url = new URL(route.request().url())
    const before = url.searchParams.get('before')
    if (before === 'event-a' && olderFailures === 0) {
      olderFailures += 1
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, error: { code: 'internal', message: 'older page boom' } }),
      })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, events: pagedComments(before), truncated: false, hasOlder: before !== 'event-old' }),
    })
  })
  try {
    const initialRequest = waitForCommentsPage(page, null)
    await openWorkItemTab(page)
    await page.locator(`[data-testid="cwi-card"][data-artifact-id="${BROWSER_ARTIFACT}"]`).click()
    const request = await initialRequest
    assert.equal(new URL(request.url()).searchParams.get('limit'), '200')
    await openRail(page)
    await page.locator('[data-testid="cwi-load-older"]').waitFor({ timeout: 15_000 })
    assert.equal(await page.locator('[data-testid="cwi-thread"]').count(), 2)

    const target = page.locator('[data-testid="cwi-thread"][data-thread-id="thread-b"]')
    // A summary card opens the thread's session; paging lives on the list.
    await enterThreadSession(page, target)
    assert.equal(await target.getAttribute('data-selected'), 'true', 'the opened thread is selected')
    await backToRailList(page)
    assert.equal(await target.getAttribute('data-selected'), 'true', 'loading older rows keeps the selection')

    const failedRequest = waitForCommentsPage(page, 'event-a')
    await page.getByTestId('cwi-load-older').click()
    assert.equal(new URL((await failedRequest).url()).searchParams.get('limit'), '200')
    // The list level renders the same receipt the session composer owns, so the
    // failed older page is visible without opening the thread session.
    await page.getByTestId('cwi-rail-receipt').filter({ hasText: '加载更早的批注失败' }).waitFor({ timeout: 10_000 })
    await page.getByTestId('cwi-load-older').waitFor({ timeout: 10_000 })
    assert.equal(await page.locator('[data-testid="cwi-thread"]').count(), 2)

    const olderRequest = waitForCommentsPage(page, 'event-a')
    await page.getByTestId('cwi-load-older').click()
    assert.equal(new URL((await olderRequest).url()).searchParams.get('limit'), '200')
    // A new load clears the previous receipt instead of leaving it stuck.
    await page.getByTestId('cwi-rail-receipt').waitFor({ state: 'detached', timeout: 10_000 })
    await page.locator('[data-testid="cwi-thread"][data-thread-id="thread-old"]').waitFor({ timeout: 10_000 })
    assert.equal(await page.locator('[data-testid="cwi-thread"]').count(), 3)
    assert.equal(await target.getAttribute('data-selected'), 'true', 'loading older rows must keep the selection')

    const emptyRequest = waitForCommentsPage(page, 'event-old')
    await page.getByTestId('cwi-load-older').click()
    await emptyRequest
    await page.getByTestId('cwi-load-older').waitFor({ state: 'detached', timeout: 10_000 })
    assert.equal(await page.locator('[data-testid="cwi-thread"]').count(), 3)
    await page.getByTestId('cwi-back').click()
    await backToTopicTab(page)
  } finally {
    await page.unroute('**/api/cowork.artifact.events*')
    await page.unroute('**/api/cowork.artifact.comments*')
  }
}

/**
 * The missing-file entry: the viewer names the vanished path, validates input
 * locally, reports the server's reason on failure, and on success applies the
 * returned record and re-reads the file from its new path.
 */
async function scenarioWorkItemRebind(page) {
  let reboundPath = null
  let patchedRecord = null
  let rebindRequest = null
  let rebindCalls = 0

  await page.route('**/api/cowork.artifact.events*', route => route.abort())
  await page.route('**/api/cowork.artifact.detail*', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    const record = body.record
    record.files = record.files.map(file => ({
      ...file,
      path: reboundPath ?? BROWSER_SPEC_PATH,
      missing: reboundPath === null,
      size: reboundPath === null ? file.size : Buffer.byteLength(REBOUND_SPEC, 'utf8'),
    }))
    record.primaryPath = reboundPath ?? BROWSER_SPEC_PATH
    patchedRecord = record
    await route.fulfill({ response, json: body })
  })
  await page.route('**/api/cowork.artifact.file*', async (route) => {
    const path = new URL(route.request().url()).searchParams.get('path')
    if (path === REBOUND_PATH) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          artifactId: BROWSER_ARTIFACT,
          path: REBOUND_PATH,
          mediaType: 'text/markdown',
          content: REBOUND_SPEC,
          size: Buffer.byteLength(REBOUND_SPEC, 'utf8'),
          sha256: '',
          revision: 1,
          fsVersion: 'fixture-rebound',
        }),
      })
      return
    }
    if (path === BROWSER_SPEC_PATH && reboundPath === null) {
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, error: { code: 'artifact/file-missing', message: '文件已移动' } }),
      })
      return
    }
    await route.continue()
  })
  await page.route('**/api/cowork.artifact.rebind', async (route) => {
    rebindRequest = route.request().postDataJSON()
    rebindCalls += 1
    if (rebindCalls === 1) {
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, error: { code: 'artifact/file-missing', message: '目标文件不存在' } }),
      })
      return
    }
    reboundPath = rebindRequest.newPath
    const record = {
      ...patchedRecord,
      primaryPath: reboundPath,
      files: (patchedRecord?.files ?? []).map(file => ({
        ...file,
        path: reboundPath,
        missing: false,
        size: Buffer.byteLength(REBOUND_SPEC, 'utf8'),
      })),
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, changed: true, record }),
    })
  })
  try {
    await openWorkItemTab(page)
    await page.locator(`[data-testid="cwi-card"][data-artifact-id="${BROWSER_ARTIFACT}"]`).click()
    await page.getByTestId('cwi-rebind').waitFor({ timeout: 15_000 })
    assert.match(await page.getByTestId('cwi-rebind').innerText(), new RegExp(BROWSER_SPEC_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.equal(await page.getByTestId('cwi-rebind-input').count(), 1)
    // An unusable file has no fake actions: open and export are disabled, edit is absent.
    assert.equal(await page.getByTestId('cwi-open').isDisabled(), true)
    assert.equal(await page.getByTestId('cwi-export').isDisabled(), true)
    assert.equal(await page.getByTestId('cwi-edit').count(), 0)

    // Local validation refuses an empty path and an absolute one.
    await page.getByTestId('cwi-rebind-submit').click()
    await page.getByTestId('cwi-rebind-error').waitFor({ timeout: 5_000 })
    assert.match(await page.getByTestId('cwi-rebind-error').innerText(), /请输入/)
    await page.getByTestId('cwi-rebind-input').fill('/etc/passwd')
    await page.getByTestId('cwi-rebind-submit').click()
    assert.match(await page.getByTestId('cwi-rebind-error').innerText(), /相对路径/)

    // The server's refusal is shown with its own reason and keeps the form.
    await page.getByTestId('cwi-rebind-input').fill(REBOUND_PATH)
    await page.getByTestId('cwi-rebind-submit').click()
    await page.getByTestId('cwi-rebind-error').filter({ hasText: '新路径不存在' }).waitFor({ timeout: 10_000 })
    assert.match(await page.getByTestId('cwi-rebind-error').innerText(), /目标文件不存在/)
    assert.equal(rebindRequest.oldPath, BROWSER_SPEC_PATH)
    assert.equal(rebindRequest.newPath, REBOUND_PATH)
    assert.equal(await page.getByTestId('cwi-rebind').count(), 1)

    // Success applies the returned record and re-reads the new path.
    await page.getByTestId('cwi-rebind-submit').click()
    await page.getByTestId('cwi-rebind').waitFor({ state: 'detached', timeout: 10_000 })
    await page.getByTestId('cwi-md-read').filter({ hasText: '已重新绑定' }).waitFor({ timeout: 10_000 })
    assert.match(await page.getByTestId('cwi-primary-path').innerText(), new RegExp(REBOUND_PATH.replace('.', '\\.')))
    await page.getByRole('status').filter({ hasText: '已重新绑定到' }).waitFor({ timeout: 10_000 })
    assert.equal(await page.getByTestId('cwi-open').isDisabled(), false)
    await page.getByTestId('cwi-back').click()
    await backToTopicTab(page)
  } finally {
    await page.unroute('**/api/cowork.artifact.events*')
    await page.unroute('**/api/cowork.artifact.detail*')
    await page.unroute('**/api/cowork.artifact.file*')
    await page.unroute('**/api/cowork.artifact.rebind')
  }
}

/**
 * The published attachment work item, the preview overlay's three open/close
 * paths, the fit/zoom rules, and the model-authored row.
 *
 * The fixture writes the attachment work item late so every earlier scenario
 * keeps its seeded list counts. Its `attachments.jsonl` uses the exact row
 * shape the attach tool writes (`source: 'model'`) and the comment refs the
 * browser upload path writes (`source: 'user'`); the page reads both through
 * the real detail and attachment routes.
 */
async function scenarioWorkItemAttachmentEvidence(page, fixtures) {
  await seedAttachmentArtifacts(fixtures.primary.repoPath, fixtures.primarySessionId)
  // Force the list to re-read the catalog it now shows.
  await page.locator('[data-testid="cw-tab"][data-tab="topics"]').click()
  await waitForOverview(page)
  await openWorkItemTab(page)

  // A work item with no publish log, comments, or uploads renders the empty copy.
  await page.locator(`[data-testid="cwi-card"][data-artifact-id="${BROWSER_EMPTY_ARTIFACT}"]`).click()
  await page.getByTestId('cwi-title').waitFor({ timeout: 15_000 })
  await openAttachmentsTab(page)
  assert.equal(await page.getByTestId('cwi-attachment-row').count(), 0)
  assert.match(await page.getByTestId('cwi-attachment-empty').innerText(), /还没有附件/)
  await page.getByTestId('cwi-back').click()
  await page.getByTestId('cwi-viewer').waitFor({ state: 'detached', timeout: 10_000 })

  // The attachment work item: its Markdown resolves the cowork-attachment URI
  // through the published bytes, and the page lists both publication sources.
  await page.locator(`[data-testid="cwi-card"][data-artifact-id="${BROWSER_ATTACHMENT_ARTIFACT}"]`).click()
  await page.getByTestId('cwi-title').waitFor({ timeout: 15_000 })
  await page.getByTestId('cwi-md-image').waitFor({ timeout: 15_000 })
  await page.waitForFunction(() => {
    const image = document.querySelector('[data-testid="cwi-md-image"]')
    return image !== null && image.complete && image.naturalWidth > 0
  }, undefined, { timeout: 15_000 })
  const documentImage = page.getByTestId('cwi-md-image')
  assert.equal(await documentImage.evaluate(node => node.naturalWidth), BROWSER_ATTACHMENTS.modelChart.width)
  const documentSrc = await documentImage.getAttribute('src')
  assert.match(documentSrc, /\/api\/cowork\.artifact\.attachment/)
  assert.match(documentSrc, new RegExp(BROWSER_ATTACHMENTS.modelChart.attachmentId))

  await openAttachmentsTab(page)
  const rows = page.getByTestId('cwi-attachment-row')
  await rows.first().waitFor({ timeout: 10_000 })
  assert.equal(await rows.count(), 6)
  const modelRow = attachmentRow(page, BROWSER_ATTACHMENTS.modelChart.name)
  assert.equal(await modelRow.getAttribute('data-source'), 'model')
  assert.equal(await modelRow.getByTestId('cwi-attachment-model').innerText(), '模型生成')
  const userRow = attachmentRow(page, BROWSER_ATTACHMENTS.userShot.name)
  assert.equal(await userRow.getAttribute('data-source'), 'user')
  assert.equal(await userRow.getByTestId('cwi-attachment-model').count(), 0)
  for (const name of [
    BROWSER_ATTACHMENTS.userShot.name,
    BROWSER_ATTACHMENTS.modelChart.name,
    BROWSER_ATTACHMENTS.userNote.name,
  ]) {
    const row = attachmentRow(page, name)
    assert.match(await row.getByTestId('cwi-attachment-link').getAttribute('href'), /\/api\/cowork\.artifact\.attachment/)
  }
  // The missing row marks absent bytes after its thumbnail fails to load.
  const missingRow = attachmentRow(page, BROWSER_ATTACHMENTS.missing.name)
  await page.waitForFunction(
    () => document.querySelector('[data-testid="cwi-attachment-row"][data-missing="true"]') !== null,
    undefined,
    { timeout: 15_000 },
  )
  assert.equal(await missingRow.getAttribute('data-missing'), 'true')
  assert.match(await missingRow.getByTestId('cwi-attachment-meta').innerText(), /附件已缺失/)

  // Path 1: the page row. Dialog semantics, viewport size, background lock,
  // zoom, fit switching without a refetch, and Esc with focus return.
  const attachmentRequests = []
  const recordAttachmentRequest = (request) => {
    if (request.url().includes('/api/cowork.artifact.attachment')
      && request.url().includes(BROWSER_ATTACHMENTS.modelChart.attachmentId)) {
      attachmentRequests.push(request.url())
    }
  }
  page.on('request', recordAttachmentRequest)
  try {
    await modelRow.getByTestId('cwi-attachment-preview').click()
    const dialog = page.getByTestId('cwi-preview-dialog')
    await dialog.waitFor({ timeout: 15_000 })
    assert.equal(await dialog.getAttribute('role'), 'dialog')
    assert.equal(await dialog.getAttribute('aria-modal'), 'true')
    assert.match(await page.locator('.cwi-preview-title').innerText(), new RegExp(BROWSER_ATTACHMENTS.modelChart.name))
    assert.equal(await page.getByTestId('cwi-preview-model').innerText(), '模型生成')
    await waitForPreviewImage(page)
    const metrics = await assertPreviewCoversViewport(page, 24)
    assert.equal(await page.evaluate(() => document.body.style.overflow), 'hidden')
    const covered = await page.evaluate(() => {
      const node = document.elementFromPoint(window.innerWidth - 4, window.innerHeight - 4)
      return node !== null && node.closest('[data-testid="cwi-preview"]') !== null
    })
    assert.equal(covered, true, 'the backdrop covers the background surface')
    assert.equal(await page.getByTestId('cwi-preview-zoom').innerText(), '100%')
    await page.getByTestId('cwi-preview-zoom-in').click()
    assert.equal(await page.getByTestId('cwi-preview-zoom').innerText(), '110%')
    await page.getByTestId('cwi-preview-zoom-in').click()
    assert.equal(await page.getByTestId('cwi-preview-zoom').innerText(), '120%')
    await page.getByTestId('cwi-preview-zoom-out').click()
    assert.equal(await page.getByTestId('cwi-preview-zoom').innerText(), '110%')
    await page.getByTestId('cwi-preview-zoom-reset').click()
    assert.equal(await page.getByTestId('cwi-preview-zoom').innerText(), '100%')
    const requestsBeforeFit = attachmentRequests.length
    assert.equal(await page.getByTestId('cwi-preview-fit').innerText(), '适应页面')
    await page.getByTestId('cwi-preview-fit').click()
    await page.waitForFunction(() => document.querySelector('[data-testid="cwi-preview-fit"]')?.textContent === '适合宽度')
    await page.getByTestId('cwi-preview-fit').click()
    await page.waitForFunction(() => document.querySelector('[data-testid="cwi-preview-fit"]')?.textContent === '适应页面')
    assert.equal(attachmentRequests.length, requestsBeforeFit, 'fit switching must not refetch the image')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached', timeout: 10_000 })
    await waitForFocusIdentity(page, `预览 ${BROWSER_ATTACHMENTS.modelChart.name}`)
    assert.notEqual(await page.evaluate(() => document.body.style.overflow), 'hidden')
    assert.ok(Math.abs(metrics.image.width - metrics.stage.width) <= 2, 'the wide chart touches the stage width')
  } finally {
    page.off('request', recordAttachmentRequest)
  }

  // Paths 2 and 3: the thread card in the rail's session level. The user photo
  // closes on a backdrop press; the model reply image closes on the button.
  await page.getByTestId('cwi-view-tab').filter({ hasText: '文档' }).click()
  await openRail(page)
  const threadCard = page.locator('[data-testid="cwi-thread"]').filter({ hasText: '模型生成了附件图表' }).first()
  await threadCard.waitFor({ timeout: 10_000 })
  await enterThreadSession(page, threadCard)
  assert.equal(await page.getByTestId('cwi-attachment-preview').count(), 2)
  assert.equal(await page.getByTestId('cwi-attachment-model').count(), 1)
  assert.equal(await page.getByTestId('cwi-attachment-model').innerText(), '模型生成')
  const userItem = page.locator('.cwi-attachment-item').filter({ hasText: BROWSER_ATTACHMENTS.userShot.name })
  assert.equal(await userItem.getByTestId('cwi-attachment-model').count(), 0)
  const userThumb = page.getByRole('button', { name: `预览 ${BROWSER_ATTACHMENTS.userShot.name}` })
  // Focus the trigger first, the way keyboard users reach it; the provider
  // captures whatever owns focus when the preview opens.
  await userThumb.focus()
  await userThumb.click()
  await page.getByTestId('cwi-preview-dialog').waitFor({ timeout: 15_000 })
  await page.mouse.click(6, 6)
  await page.getByTestId('cwi-preview-dialog').waitFor({ state: 'detached', timeout: 10_000 })
  // All three close paths restore focus to the trigger; this one goes through
  // the backdrop's click handler, after the browser's default mousedown blur.
  await waitForFocusIdentity(page, `预览 ${BROWSER_ATTACHMENTS.userShot.name}`)
  const modelThumb = page.getByRole('button', { name: `预览 ${BROWSER_ATTACHMENTS.modelChart.name}` })
  await modelThumb.focus()
  await modelThumb.click()
  await page.getByTestId('cwi-preview-dialog').waitFor({ timeout: 15_000 })
  assert.equal(await page.getByTestId('cwi-preview-model').innerText(), '模型生成')
  await page.getByTestId('cwi-preview-close').click()
  await page.getByTestId('cwi-preview-dialog').waitFor({ state: 'detached', timeout: 10_000 })
  await waitForFocusIdentity(page, `预览 ${BROWSER_ATTACHMENTS.modelChart.name}`)
  await backToRailList(page)

  // Wide image: contain touches the stage width and keeps the aspect ratio.
  await openAttachmentsTab(page)
  await attachmentRow(page, BROWSER_ATTACHMENTS.wide.name).getByTestId('cwi-attachment-preview').click()
  await page.getByTestId('cwi-preview-dialog').waitFor({ timeout: 15_000 })
  await waitForPreviewImage(page)
  const wideMetrics = await previewMetrics(page)
  assert.ok(Math.abs(wideMetrics.image.width - wideMetrics.stage.width) <= 2, 'contain touches the stage width')
  const wideAspect = BROWSER_ATTACHMENTS.wide.width / BROWSER_ATTACHMENTS.wide.height
  assert.ok(Math.abs(wideMetrics.image.height - Math.round(wideMetrics.image.width / wideAspect)) <= 3)
  assert.equal(await page.getByTestId('cwi-preview-fit').innerText(), '适应页面')
  await page.keyboard.press('Escape')
  await page.getByTestId('cwi-preview-dialog').waitFor({ state: 'detached', timeout: 10_000 })

  // Long image: the default fit is width, and the stage scrolls vertically.
  await attachmentRow(page, BROWSER_ATTACHMENTS.long.name).getByTestId('cwi-attachment-preview').click()
  await page.getByTestId('cwi-preview-dialog').waitFor({ timeout: 15_000 })
  await waitForPreviewImage(page)
  const longMetrics = await previewMetrics(page)
  assert.equal(await page.getByTestId('cwi-preview-fit').innerText(), '适合宽度')
  assert.ok(Math.abs(longMetrics.image.width - longMetrics.stage.width) <= 2, 'width fit touches the stage width')
  assert.ok(longMetrics.image.height > longMetrics.stage.height, 'the long image is taller than the stage')
  const longScroll = await page.evaluate(() => {
    const stage = document.querySelector('.cwi-preview-stage')
    return stage === null ? null : { scrollHeight: stage.scrollHeight, clientHeight: stage.clientHeight }
  })
  assert.ok(longScroll !== null && longScroll.scrollHeight > longScroll.clientHeight + 10, 'the stage scrolls vertically')
  await page.keyboard.press('Escape')
  await page.getByTestId('cwi-preview-dialog').waitFor({ state: 'detached', timeout: 10_000 })

  // Text attachment: read-only pre slice, truncation note, and the full download.
  await attachmentRow(page, BROWSER_ATTACHMENTS.userNote.name).getByTestId('cwi-attachment-preview').click()
  const textPreview = page.getByTestId('cwi-preview-text')
  await textPreview.waitFor({ timeout: 15_000 })
  await page.waitForFunction(
    (head) => document.querySelector('[data-testid="cwi-preview-text"]')?.textContent?.includes(head) === true,
    BROWSER_ATTACHMENT_TEXT_HEAD,
    { timeout: 15_000 },
  )
  assert.match(await textPreview.innerText(), new RegExp(BROWSER_ATTACHMENT_TEXT_HEAD))
  assert.equal(await page.getByTestId('cwi-preview-truncated').isVisible(), true)
  assert.match(await page.getByTestId('cwi-preview-download').getAttribute('href'), /\/api\/cowork\.artifact\.attachment/)
  await page.keyboard.press('Escape')
  await page.getByTestId('cwi-preview-dialog').waitFor({ state: 'detached', timeout: 10_000 })

  // Missing bytes: opening the row's preview reports the same absent state.
  await missingRow.getByTestId('cwi-attachment-preview').click()
  const missingPreview = page.getByTestId('cwi-preview-missing')
  await missingPreview.waitFor({ timeout: 15_000 })
  assert.match(await missingPreview.innerText(), /附件已缺失/)
  await page.keyboard.press('Escape')
  await page.getByTestId('cwi-preview-dialog').waitFor({ state: 'detached', timeout: 10_000 })

  // A viewer refresh re-reads the publish log; the document image and both
  // sources survive the server round-trip.
  await page.getByTestId('cwi-view-tab').filter({ hasText: '文档' }).click()
  await refreshViewer(page)
  await page.getByTestId('cwi-md-image').waitFor({ timeout: 15_000 })
  await page.waitForFunction(
    (width) => {
      const image = document.querySelector('[data-testid="cwi-md-image"]')
      return image !== null && image.complete && image.naturalWidth === width
    },
    BROWSER_ATTACHMENTS.modelChart.width,
    { timeout: 15_000 },
  )
  await openAttachmentsTab(page)
  assert.equal(await rows.count(), 6)
  assert.equal(await attachmentRow(page, BROWSER_ATTACHMENTS.modelChart.name).getAttribute('data-source'), 'model')
  assert.equal(await attachmentRow(page, BROWSER_ATTACHMENTS.userShot.name).getAttribute('data-source'), 'user')

  await page.getByTestId('cwi-back').click()
  await page.getByTestId('cwi-viewer').waitFor({ state: 'detached', timeout: 10_000 })
  await backToTopicTab(page)
}

/**
 * The four responsive widths: no horizontal page scroll, and at 390 the open
 * preview stays inside the viewport with the footer below the image stage.
 */
async function scenarioWorkItemResponsive(page) {
  const viewports = [
    { width: 1280, height: 900 },
    { width: 1024, height: 900 },
    { width: 768, height: 900 },
    { width: 390, height: 844 },
  ]
  const settleLayout = () => page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => { requestAnimationFrame(resolve) })
  }))
  try {
    await openWorkItemTab(page)
    await page.locator(`[data-testid="cwi-card"][data-artifact-id="${BROWSER_ATTACHMENT_ARTIFACT}"]`).click()
    await page.getByTestId('cwi-title').waitFor({ timeout: 15_000 })
    await openAttachmentsTab(page)
    for (const viewport of viewports) {
      await page.setViewportSize(viewport)
      await settleLayout()
      const scrolled = await page.evaluate(() => ({
        document: document.documentElement.scrollWidth,
        body: document.body.scrollWidth,
        width: window.innerWidth,
      }))
      assert.ok(scrolled.document <= scrolled.width + 1, `page horizontal scroll at ${viewport.width}: ${scrolled.document}`)
      assert.ok(scrolled.body <= scrolled.width + 1, `body horizontal scroll at ${viewport.width}: ${scrolled.body}`)
      assert.equal(await page.getByTestId('cwi-viewer').isVisible(), true)
    }

    // 390: the dialog fits the narrow viewport and the footer never covers the
    // image. The host shell overlays the viewer with the right sidebar at this
    // width, so the dialog is opened wide and then resized with it open; the
    // §9.2 narrow formula is what the measurement below proves.
    await page.setViewportSize({ width: 1440, height: 1000 })
    await settleLayout()
    await attachmentRow(page, BROWSER_ATTACHMENTS.modelChart.name).getByTestId('cwi-attachment-preview').click()
    const dialog = page.getByTestId('cwi-preview-dialog')
    await dialog.waitFor({ timeout: 15_000 })
    await waitForPreviewImage(page)
    await page.setViewportSize({ width: 390, height: 844 })
    await settleLayout()
    await page.waitForFunction(() => {
      const stage = document.querySelector('.cwi-preview-stage')
      const image = document.querySelector('[data-testid="cwi-preview-image"]')
      return stage !== null && image !== null && Number.parseFloat(image.style.width) <= stage.clientWidth + 1
    }, undefined, { timeout: 10_000 })
    const metrics = await assertPreviewCoversViewport(page, 12)
    assert.ok(metrics.dialog.left >= -1, 'the dialog starts inside the viewport')
    assert.ok(metrics.dialog.right <= metrics.viewport.width + 1, 'the dialog ends inside the viewport')
    assert.ok(metrics.stage.bottom <= metrics.footer.top + 1, 'the footer sits below the image stage')
    const overflow = await page.evaluate(() => ({
      document: document.documentElement.scrollWidth,
      width: window.innerWidth,
    }))
    assert.ok(overflow.document <= overflow.width + 1, 'the open preview adds no page horizontal scroll')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached', timeout: 10_000 })
    // The narrow shell overlays the viewer, so return to the lane width before
    // driving the toolbar back action.
    await page.setViewportSize({ width: 1440, height: 1000 })
    await settleLayout()
    await page.getByTestId('cwi-back').click()
    await page.getByTestId('cwi-viewer').waitFor({ state: 'detached', timeout: 10_000 })
  } finally {
    await page.setViewportSize({ width: 1440, height: 1000 }).catch(() => {})
  }
  await backToTopicTab(page)
}

/** Run the interaction journeys in their seeded order. */
export async function runWorkItemViewer(page, fixtures) {
  await check('the work item and its threads are operable from the keyboard with a visible focus ring', () => scenarioWorkItemKeyboard(page))
  await check('the narrow layout keeps the viewer readable and the rail at the viewport edge', () => scenarioWorkItemNarrow(page))
  await check('comment pagination loads older threads and merges them in order', () => scenarioWorkItemPaging(page))
  await check('the rebind form validates, reports the server refusal, and applies the new path', () => scenarioWorkItemRebind(page))
  await check('the attachment work item publishes model and user rows with preview, fit, and zoom', () => scenarioWorkItemAttachmentEvidence(page, fixtures))
  await check('the responsive layout adds no horizontal scroll from 1280 to 390', () => scenarioWorkItemResponsive(page))
}
