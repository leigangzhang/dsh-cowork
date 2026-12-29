/** Work-item reading journeys: the comment chain, Markdown surface, typed viewers, and source annotate. */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { check } from '../support/checks.mjs'
import {
  BROWSER_ARTIFACT,
  BROWSER_GREETING,
  BROWSER_SPEC,
  BROWSER_SPEC_PATH,
  BROWSER_TOPICS,
} from '../fixtures.mjs'
import {
  artifactCard,
  backToRailList,
  backToTopicTab,
  chatTab,
  coworkTab,
  editorText,
  ensurePanel,
  ensureTopicList,
  enterThreadSession,
  fillEditor,
  openRail,
  openWorkItemTab,
  refreshViewer,
  selectReadingRange,
  selectReadingText,
  selectReadingTextImmediately,
  selectSourceRange,
  settleFrames,
  showSourceRange,
  dismissSourceEntry,
  waitForComposerFocus,
  waitForDocKind,
  waitForPost,
  chainState,
} from './shared.mjs'
import {
  FRONTMATTER_MARKDOWN,
  TABLE_COMMENT,
  assertSourceText,
  closeViewerAndReopenList,
  dispatchContextMenuOnSelection,
  markdownFile,
  richMarkdown,
  toggleTextEditing,
} from './work-item-support.mjs'

/**
 * The read-only work-item chain: rail → main viewer → line selection → anchored
 * comment → thread resolve → reopen. The server persists every row, so the
 * reopen also proves the list and detail do not live only in memory.
 */
async function scenarioWorkItemChain(page) {
  // Delay the first list read so the rail's loading surface is observable
  // rather than a sleep.
  let delayed = false
  await page.route('**/api/cowork.artifact.list*', async (route) => {
    if (!delayed) {
      delayed = true
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    // The loading probe holds one request; a session or panel transition may
    // release the route before this handler resumes, which is not the check.
    await route.continue().catch(() => {})
  })
  await ensurePanel(page)
  await ensureTopicList(page)
  await page.locator('[data-testid="cw-tab"][data-tab="work-items"]').click()
  const loading = page.getByTestId('cwi-list')
  await loading.waitFor({ timeout: 10_000 })
  assert.equal(await loading.getAttribute('data-phase'), 'loading')
  const card = await artifactCard(page)
  await page.unroute('**/api/cowork.artifact.list*')

  // Filters keep the one seeded item visible and count it.
  const allFilter = page.locator('[data-testid="cwi-filter"][data-filter="all"]')
  assert.match(await allFilter.innerText(), /全部 1/)
  await page.locator('[data-testid="cwi-filter"][data-filter="confirmed"]').click()
  await page.getByTestId('cwi-list').getByText('这个筛选下没有工作项。').waitFor()
  await allFilter.click()
  await card.waitFor()

  await card.click()
  const viewer = page.getByTestId('cwi-viewer')
  await viewer.waitFor({ timeout: 15_000 })
  assert.equal(await page.getByTestId('cwi-title').innerText(), '浏览器交付物')
  await openRail(page)
  assert.match(await page.getByTestId('cwi-status').innerText(), /需反馈/)
  // The rail opens at the read-only list level: one summary card per thread.
  assert.equal(await page.getByTestId('cwi-rail-list').isVisible(), true)
  const existing = page.locator('[data-testid="cwi-thread"]').filter({ hasText: '已有的浏览器批注' })
  await existing.waitFor({ timeout: 10_000 })
  assert.equal(await existing.getAttribute('data-resolved'), 'false')
  assert.equal(await page.getByTestId('cwi-composer').count(), 0, 'the list level holds no composer')

  // A cross-block text selection becomes one anchored comment; the floating
  // entry opens the session level for the new annotation, where the composer
  // and the anchor header are.
  await selectReadingRange(page, '第一段：逐行批注。', '第二段：模型与用户共享的版本。')
  await page.getByTestId('cwi-annotate').click()
  await page.getByTestId('cwi-rail-session').waitFor({ timeout: 10_000 })
  assert.match(await page.getByTestId('cwi-rail').innerText(), /第 3–4 行/)
  const composer = page.getByTestId('cwi-composer')
  const commentRequest = page.waitForRequest((request) => {
    try {
      return new URL(request.url()).pathname === '/api/cowork.artifact.comment'
    } catch {
      return false
    }
  })
  await composer.fill('浏览器 lane 的新批注')
  await page.getByTestId('cwi-submit').click()
  const postedAnchor = (await commentRequest).postDataJSON().anchor
  assert.equal(postedAnchor.startLine, 3)
  assert.equal(postedAnchor.endLine, 4)
  assert.match(postedAnchor.selectedText, /第一段/)
  assert.match(postedAnchor.selectedText, /第二段/)
  const created = page.locator('[data-testid="cwi-thread"]').filter({ hasText: '浏览器 lane 的新批注' })
  await created.waitFor({ timeout: 10_000 })
  assert.equal(await created.getAttribute('data-resolved'), 'false')
  chainState.threadId = await created.getAttribute('data-thread-id')

  // The three-state filter belongs to the list level: return there before
  // reading it. Pending keeps both unresolved cards and hides the (empty)
  // resolved summary.
  await backToRailList(page)
  const filter = page.getByTestId('cwi-thread-filter')
  await filter.selectOption('pending')
  assert.equal(await page.locator('[data-testid="cwi-thread"]').count(), 2)
  assert.equal(await page.getByTestId('cwi-resolved-line').count(), 0)
  await page.getByTestId('cwi-rail-pending-filter').uncheck({ force: true })
  assert.equal(await filter.inputValue(), 'all')

  // Resolve it from its session level: the server appends one resolve row and
  // the list level groups it under the resolved summary.
  await enterThreadSession(page, created)
  await page.getByTestId('cwi-thread-toggle').click()
  await backToRailList(page)
  await page.getByTestId('cwi-resolved-line').waitFor({ timeout: 10_000 })
  await page.getByTestId('cwi-resolved-line').click()
  const resolvedCard = page.locator(`[data-testid="cwi-thread"][data-thread-id="${chainState.threadId}"]`)
  await resolvedCard.waitFor({ timeout: 10_000 })
  assert.equal(await resolvedCard.getAttribute('data-resolved'), 'true')
  // Expanded resolved cards must disappear under pending, not just the summary.
  await filter.selectOption('pending')
  assert.equal(await resolvedCard.count(), 0)
  assert.equal(await page.getByTestId('cwi-resolved-line').count(), 0)
  await filter.selectOption('resolved')
  await resolvedCard.waitFor({ timeout: 10_000 })
  assert.equal(await resolvedCard.getAttribute('data-resolved'), 'true')
  await filter.selectOption('all')
  await resolvedCard.waitFor({ timeout: 10_000 })

  // Back to the conversation, then reopen: the server serves the same thread.
  await page.getByTestId('cwi-back').click()
  const list = await openWorkItemTab(page)
  await list.waitFor()
  await card.click()
  await openRail(page)
  await page.getByTestId('cwi-resolved-line').waitFor({ timeout: 10_000 })
  await page.getByTestId('cwi-resolved-line').click()
  const reopened = page.locator(`[data-testid="cwi-thread"][data-thread-id="${chainState.threadId}"]`)
  await reopened.waitFor({ timeout: 10_000 })
  assert.equal(await reopened.getAttribute('data-resolved'), 'true')

  // The comment submitted above was delivered to this Session by the real
  // dispatcher. In Chat the marker message renders as a folded disclosure row;
  // the marker sentinel itself never reaches the user-visible text. (The
  // scripted provider echoes the prompt into its assistant reply, so the
  // marker assertion is scoped to the user rows.)
  await chatTab(page).click()
  await viewer.waitFor({ state: 'detached', timeout: 10_000 })
  const annotationRow = page.locator('.cw-annotation-row').first()
  await annotationRow.waitFor({ timeout: 30_000 })
  const annotationTrigger = annotationRow.locator('.cw-annotation-trigger')
  assert.equal(await annotationTrigger.getAttribute('aria-expanded'), 'false', 'a delivery starts collapsed')
  assert.match(await annotationTrigger.innerText(), /批注投递/)
  assert.match(await annotationTrigger.innerText(), /处理工作项「浏览器交付物」/)
  const annotationBodyId = await annotationTrigger.getAttribute('aria-controls')
  assert.ok(annotationBodyId !== null && annotationBodyId !== '', 'the trigger controls its body')
  const userRowsText = (await page.locator('[data-chat-flow-kind="user"]').allInnerTexts()).join('\n')
  assert.equal(userRowsText.includes('\uE000'), false, 'the marker sentinel must not reach user text')
  assert.equal(userRowsText.includes('\uE001'), false)
  assert.equal(userRowsText.includes('cowork-annotation/v1'), false)
  await annotationTrigger.click()
  assert.equal(await annotationTrigger.getAttribute('aria-expanded'), 'true')
  const annotationBody = page.locator(`[id="${annotationBodyId}"]`)
  await annotationBody.waitFor({ timeout: 10_000 })
  assert.match(await annotationBody.innerText(), /Annotations \(/)
  assert.match(await annotationBody.innerText(), /Work item: /)
  await annotationBody.focus()
  await page.keyboard.press('Escape')
  assert.equal(await annotationTrigger.getAttribute('aria-expanded'), 'false', 'Escape collapses the row')
  assert.equal(
    await page.evaluate(() => document.activeElement?.className.includes('cw-annotation-trigger') === true),
    true,
    'Escape returns focus to the trigger',
  )
  const ordinaryUser = '[data-chat-flow-kind="user"]:not(:has(.cw-annotation-row))'
  const userRows = page.locator(ordinaryUser).filter({ has: page.locator('[data-message-bubble], .cw-user-row') })
  assert.ok(await userRows.count() >= 1, 'ordinary user text stays in its message bubble')
  assert.equal(await page.locator('.cw-annotation-row').count(), 1)

  // Verify the same accessible copy behaviour on the native and legacy rows.
  const userRow = userRows.first()
  await userRow.getByTestId('fixture-user-source').waitFor({ timeout: 10_000 })
  const copyButton = userRow.locator('[data-clock="start"] button').first()
  assert.equal(await copyButton.getAttribute('aria-label'), '复制')
  assert.equal(await userRow.getByText(BROWSER_GREETING, { exact: true }).count(), 1)
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {
    origin: new URL(page.url()).origin,
  })
  await page.evaluate(() => navigator.clipboard.writeText('复制检查初值'))
  await userRow.hover()
  const copyControl = await copyButton.elementHandle()
  assert.notEqual(copyControl, null)
  const copiedLabel = await userRow.locator('.cw-user-row').count() > 0 ? '已复制' : '复制成功'
  await Promise.all([
    page.waitForFunction(({ button, label }) => button.getAttribute('aria-label') === label,
      { button: copyControl, label: copiedLabel }, { timeout: 10_000 }),
    copyButton.click(),
  ])
  const copied = await page.evaluate(() => navigator.clipboard.readText())
  assert.equal(copied, BROWSER_GREETING, 'the copy affordance must write only the message text')
  await page.waitForFunction((button) => button.getAttribute('aria-label') === '复制', copyControl, { timeout: 10_000 })
  await userRow.getByTestId('fixture-user-source').click()
  const legacy = page.getByTestId('fixture-legacy-rows')
  assert.equal(await legacy.getByText('旧版来源', { exact: true }).count(), 1)
  assert.equal(await legacy.getByText('旧版普通消息', { exact: true }).count(), 2)
  const legacyCopy = legacy.getByRole('button', { name: '复制', exact: true }).first()
  await legacyCopy.click()
  await legacy.getByRole('button', { name: '已复制', exact: true }).waitFor({ timeout: 10_000 })
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '旧版普通消息')
  const legacyDisclosure = legacy.getByRole('button', { name: /旧版批注/ })
  await legacyDisclosure.click()
  assert.equal(await legacy.getByRole('region', { name: '批注上下文' }).innerText(), '旧版正文')
  await legacy.getByTestId('fixture-legacy-close').click()
  assert.equal(await legacy.count(), 0)
  await coworkTab(page).click()
  await viewer.waitFor({ timeout: 10_000 })

  await page.getByTestId('cwi-back').click()
  await backToTopicTab(page)
}

async function scenarioWorkItemMarkdown(page, fixtures) {
  // A local image endpoint proves the successful <img> path without external
  // network: the reading surface only needs a real decodable response.
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  )
  const imageServer = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'image/png' })
    response.end(png)
  })
  await new Promise((resolve) => { imageServer.listen(0, '127.0.0.1', resolve) })
  const address = imageServer.address()
  const imageBase = `http://127.0.0.1:${address.port}`
  let fileContent = richMarkdown(imageBase)
  await page.route('**/api/cowork.artifact.file*', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(markdownFile(fileContent)) })
  })
  // The seeded file has no line 14; mock one thread there so the table block's
  // pin is exercised without inventing a server-side anchor.
  await page.route('**/api/cowork.artifact.comments*', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    body.events = [...(body.events ?? []), TABLE_COMMENT]
    await route.fulfill({ response, json: body })
  })
  try {
    await openWorkItemTab(page)
    await page.locator(`[data-testid="cwi-card"][data-artifact-id="${BROWSER_ARTIFACT}"]`).click()
    const reading = page.getByTestId('cwi-md-read')
    await reading.waitFor({ timeout: 15_000 })

    // Rich block rendering.
    assert.equal(await page.getByTestId('cwi-md-frontmatter').count(), 0)
    assert.match(await reading.innerText(), /富文本标题/)
    assert.ok(await page.locator('.cwi-md-read strong').count() >= 1)
    assert.equal(await page.locator('.cwi-md-read del').count(), 1)
    assert.ok(await page.locator('.cwi-md-read code').count() >= 1)
    const link = page.locator('.cwi-md-link').first()
    assert.equal(await link.getAttribute('href'), 'https://example.com/spec')
    assert.equal(await link.getAttribute('target'), '_blank')
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer')
    assert.equal(await page.locator('a[href="./docs/x.md"]').count(), 0, 'relative links stay text')
    assert.match(await reading.innerText(), /<img src=x onerror=alert\(1\)> 按字面显示/)
    assert.equal(await page.locator('.cwi-md-hr').count(), 1)
    assert.match(await page.locator('.cwi-md-pre').innerText(), /const a = 1/)

    const boxes = page.getByTestId('cwi-md-task')
    assert.equal(await boxes.count(), 2)
    assert.equal(await boxes.nth(0).isChecked(), true)
    assert.equal(await boxes.nth(1).isChecked(), false)
    assert.equal(await boxes.nth(0).isDisabled(), true)

    const ordered = page.locator('.cwi-md-read ol')
    assert.equal(await ordered.count(), 1)
    assert.equal(await ordered.getAttribute('start'), '3')
    assert.match(await ordered.innerText(), /三/)

    const headers = page.locator('.cwi-md-table th')
    assert.equal(await headers.count(), 3)
    assert.equal(await headers.nth(0).evaluate(element => element.style.textAlign), 'left')
    assert.equal(await headers.nth(1).evaluate(element => element.style.textAlign), 'center')
    assert.equal(await headers.nth(2).evaluate(element => element.style.textAlign), 'right')

    // Reading ↔ source keeps the place: scroll the quote to the top, switch to
    // the editor and back, and the same block is near the reading top.
    const scrollSetup = await page.evaluate(() => {
      const content = document.querySelector('[data-testid="cwi-content"]')
      const marker = [...document.querySelectorAll('[data-src-kind="paragraph"]')]
        .find(element => element.textContent?.trim() === '滚动锚点段落。')
      if (content === null || marker === undefined) return null
      const targetLine = Number(marker.getAttribute('data-src-start'))
      content.scrollTop += marker.getBoundingClientRect().top - content.getBoundingClientRect().top
      return {
        targetLine,
        scrollTop: content.scrollTop,
        maxScroll: content.scrollHeight - content.clientHeight,
      }
    })
    assert.notEqual(scrollSetup, null, 'the reading content and scroll marker must exist')
    assert.ok(scrollSetup.scrollTop > 0, `the reading content must scroll (${JSON.stringify(scrollSetup)})`)
    await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => { requestAnimationFrame(resolve) })
    }))
    await page.waitForFunction((line) => {
      const article = document.querySelector('[data-testid="cwi-md-read"]')
      return Number(article?.getAttribute('data-viewport-line') ?? '0') === line
    }, scrollSetup.targetLine, { timeout: 5_000 })
    await page.getByTestId('cwi-mode').click()
    await page.getByTestId('cwi-editor').waitFor({ timeout: 10_000 })
    await page.locator('.cm-line').filter({ hasText: '滚动锚点段落。' }).first().waitFor({ timeout: 10_000 })
    await page.getByTestId('cwi-mode').click()
    await reading.waitFor({ timeout: 10_000 })
    // The focus scroll is a passive effect after the remount; wait for it
    // instead of sampling the pre-effect layout.
    await page.waitForFunction(() => {
      const content = document.querySelector('[data-testid="cwi-content"]')
      const marker = [...document.querySelectorAll('[data-src-kind="paragraph"]')]
        .find(element => element.textContent?.trim() === '滚动锚点段落。')
      if (marker === undefined || content === null) return false
      return marker.getBoundingClientRect().top - content.getBoundingClientRect().top < 140
    }, undefined, { timeout: 5_000 })
    const markerTop = await page.evaluate(() => {
      const content = document.querySelector('[data-testid="cwi-content"]')
      const marker = [...document.querySelectorAll('[data-src-kind="paragraph"]')]
        .find(element => element.textContent?.trim() === '滚动锚点段落。')
      return marker === undefined || content === null
        ? Number.POSITIVE_INFINITY
        : marker.getBoundingClientRect().top - content.getBoundingClientRect().top
    })
    assert.ok(markerTop < 140, `the scroll marker should be near the reading top (top=${markerTop})`)

    // The successful image loads from the local endpoint; the two closed-port
    // images keep the dashed placeholder, and the missing alt gets a caption.
    // Wait for both closed-port images to settle into placeholders before
    // counting: the successful image renders immediately, the failed ones only
    // after their error event.
    await page.getByTestId('cwi-md-image-failed').first().waitFor({ timeout: 20_000 })
    assert.equal(await page.getByTestId('cwi-md-image-failed').count(), 2)
    await page.waitForFunction(() => {
      const image = document.querySelector('[data-testid="cwi-md-image"]')
      return image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0
    }, undefined, { timeout: 20_000 })
    assert.equal(await page.getByTestId('cwi-md-image').count(), 1)
    assert.match(await page.getByTestId('cwi-md-image-failed').nth(1).innerText(), /未提供图片说明/)
    // markdown-it accepts data:image by default; the allowlist must refuse it.
    assert.equal(await page.getByTestId('cwi-md-image-unavailable').count(), 1)
    assert.equal(await page.locator('img[src^="data:"]').count(), 0)

    // Paragraph pin: the seeded and chain threads group on line 3.
    const pin = page.getByTestId('cwi-md-pin').first()
    await pin.waitFor({ timeout: 10_000 })
    assert.match(await pin.getAttribute('aria-label'), /第 1 条批注，共 2 条，第 3 行/)
    await pin.click()
    await page.locator('.cwi-md-thread-target').first().waitFor({ timeout: 10_000 })
    // Escape drops the selected-thread highlight and the floating entry.
    await page.keyboard.press('Escape')
    await page.locator('.cwi-md-thread-target').waitFor({ state: 'detached', timeout: 10_000 })
    // Clicking another block also drops the highlight.
    await pin.click()
    await page.locator('.cwi-md-thread-target').first().waitFor({ timeout: 10_000 })
    await page.locator('[data-src-kind="paragraph"]').filter({ hasText: '尾部段落 0。' }).click()
    await page.locator('.cwi-md-thread-target').waitFor({ state: 'detached', timeout: 10_000 })

    // Table pin: the outer block owns it, so the inner scroller cannot clip it
    // or grow the paper with phantom overflow.
    const tablePin = page.locator('.cwi-md-table-block [data-testid="cwi-md-pin"]')
    await tablePin.waitFor({ timeout: 10_000 })
    assert.equal(await tablePin.isVisible(), true)
    // The table may legitimately scroll inside the paper; the pin must not add
    // its own overflow to that scroller.
    const scroll = await page.locator('.cwi-md-table-wrap').evaluate((element) => ({
      wrapScrollWidth: element.scrollWidth,
      tableWidth: element.querySelector('table')?.scrollWidth ?? 0,
    }))
    assert.ok(
      scroll.wrapScrollWidth <= scroll.tableWidth + 1,
      `the table pin adds phantom overflow: ${JSON.stringify(scroll)}`,
    )
    await tablePin.click()
    await page.locator('[data-testid="cwi-thread"]').filter({ hasText: '表格批注' }).waitFor({ timeout: 10_000 })
    await page.keyboard.press('Escape')

    // Back to the paragraph at the top: a real user can only select visible
    // text, and the entry position derives from the selection rectangle.
    await page.evaluate(() => {
      const content = document.querySelector('[data-testid="cwi-content"]')
      if (content !== null) content.scrollTop = 0
    })
    await page.waitForFunction(() => {
      const article = document.querySelector('[data-testid="cwi-md-read"]')
      return Number(article?.getAttribute('data-viewport-line') ?? '0') === 1
    }, undefined, { timeout: 5_000 })

    // Selection annotate: the entry is debounced, the anchor keeps the sub-line
    // text, and the composer shows that text beside the line range.
    await page.route('**/api/cowork.artifact.comment*', async (route) => {
      await route.continue({ postData: JSON.stringify({ ...route.request().postDataJSON(), dispatch: false }) })
    })
    assert.equal(await selectReadingTextImmediately(page, '粗体'), true, 'the floating entry is deferred')
    // A zero-delay render would already be in the DOM after this short window;
    // the debounce constant keeps it out until the real boundary.
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 30)))
    assert.equal(await page.getByTestId('cwi-md-selection').count(), 0, 'the entry respects the debounce window')
    await page.getByTestId('cwi-md-selection').waitFor({ timeout: 10_000 })
    // The floating entry is the shared annotate pop: one class for both
    // surfaces, the reading surface's test id, the range chip, and the button.
    // The old selection bar is gone everywhere.
    const readingEntry = page.getByTestId('cwi-md-selection')
    assert.equal(await readingEntry.evaluate(element => element.classList.contains('cwi-annotate-pop')), true)
    assert.match(await readingEntry.locator('.cwi-annotate-range').innerText(), /第 3 行/)
    assert.equal(await page.locator('.cwi-selection-bar').count(), 0, 'the old selection bar is gone')
    // Shift+F10 opens the same entry and focuses its annotate button.
    await page.keyboard.press('Escape')
    await readingEntry.waitFor({ state: 'detached', timeout: 5_000 })
    await page.keyboard.press('Shift+F10')
    await readingEntry.waitFor({ timeout: 10_000 })
    // The handler focuses the entry's button in an animation frame after the
    // entry mounts; wait for that frame instead of sampling it.
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('data-testid') === 'cwi-annotate',
      undefined,
      { timeout: 5_000 },
    )
    // A context-menu request on the same selection opens it too.
    await page.keyboard.press('Escape')
    await readingEntry.waitFor({ state: 'detached', timeout: 5_000 })
    const contextDispatched = await page.evaluate(dispatchContextMenuOnSelection)
    assert.equal(contextDispatched, true, 'the selection must be available for a context-menu request')
    await readingEntry.waitFor({ timeout: 10_000 })
    await page.getByTestId('cwi-annotate').click()
    await page.getByTestId('cwi-rail-session').waitFor({ timeout: 10_000 })
    assert.match(await page.getByTestId('cwi-rail').innerText(), /第 3 行/)
    assert.equal(await page.getByTestId('cwi-selected-text').innerText(), '粗体')
    const commentRequest = page.waitForRequest((request) => {
      try {
        return new URL(request.url()).pathname === '/api/cowork.artifact.comment'
      } catch {
        return false
      }
    })
    await page.getByTestId('cwi-composer').fill('阅读态选区批注')
    await page.getByTestId('cwi-submit').click()
    const anchor = (await commentRequest).postDataJSON().anchor
    assert.equal(anchor.startLine, 3)
    assert.equal(anchor.endLine, 3)
    assert.equal(anchor.selectedText, '粗体')
    await page.locator('[data-testid="cwi-thread"]').filter({ hasText: '阅读态选区批注' }).waitFor({ timeout: 10_000 })
    assert.match(await page.getByTestId('cwi-md-pin').first().getAttribute('aria-label'), /共 3 条/)
    await page.unroute('**/api/cowork.artifact.comment*')

    // Back to the real file for the draft-gate and frontmatter checks.
    await page.unroute('**/api/cowork.artifact.file*')
    await page.getByTestId('cwi-more').click()
    await page.getByTestId('cwi-menu-refresh').click()
    await reading.filter({ hasText: '第一段：逐行批注。' }).waitFor({ timeout: 15_000 })

    // A dirty draft renders the draft but hides pins and disables annotating.
    await page.getByTestId('cwi-edit').click()
    await page.getByTestId('cwi-editor').waitFor({ timeout: 10_000 })
    await page.route('**/api/cowork.artifact.edit*', route => route.abort())
    await page.getByTestId('cwi-editor').locator('.cm-line').first().click({ position: { x: 2, y: 5 } })
    await page.keyboard.press('End')
    await page.keyboard.insertText('草稿')
    await page.getByTestId('cwi-mode').click()
    await reading.waitFor({ timeout: 10_000 })
    assert.equal(await page.getByTestId('cwi-md-pin').count(), 0, 'pins hide while the draft is unsaved')
    await page.getByText(/未保存草稿：保存后可批注/).first().waitFor({ timeout: 10_000 })
    await selectReadingText(page, '第一段')
    assert.equal(await page.getByTestId('cwi-annotate').isDisabled(), true)
    await page.keyboard.press('Escape')

    // Saving the draft restores the pins.
    await page.unroute('**/api/cowork.artifact.edit*')
    await page.getByTestId('cwi-edit').click()
    await page.getByTestId('cwi-editor').waitFor({ timeout: 10_000 })
    const saved = waitForPost(page, '/api/cowork.artifact.edit')
    await page.getByTestId('cwi-editor').locator('.cm-line').first().click({ position: { x: 2, y: 5 } })
    await page.keyboard.press('End')
    await page.keyboard.insertText('已保存')
    assert.equal((await saved).status(), 200)
    await page.getByTestId('cwi-mode').click()
    await reading.waitFor({ timeout: 10_000 })
    await page.getByTestId('cwi-md-pin').first().waitFor({ timeout: 10_000 })

    // Frontmatter is a collapsed, read-only block: an anchor inside it gets no
    // pin, and selecting its text must not open the annotate entry.
    fileContent = FRONTMATTER_MARKDOWN
    await page.route('**/api/cowork.artifact.file*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(markdownFile(fileContent)) })
    })
    await page.getByTestId('cwi-more').click()
    await page.getByTestId('cwi-menu-refresh').click()
    const frontmatter = page.getByTestId('cwi-md-frontmatter')
    await frontmatter.waitFor({ timeout: 15_000 })
    // The details element is collapsed: read the stored text, not innerText.
    assert.match(await page.locator('.cwi-md-frontmatter-body').textContent(), /status: proposed/)
    assert.equal(await page.getByTestId('cwi-md-pin').count(), 0)
    await frontmatter.locator('summary').click()
    await page.evaluate(() => {
      const body = document.querySelector('.cwi-md-frontmatter-body')
      if (body === null) return
      const range = document.createRange()
      range.selectNodeContents(body)
      const selection = window.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
    })
    await page.waitForTimeout(200)
    assert.equal(await page.getByTestId('cwi-md-selection').count(), 0, 'frontmatter is not annotatable')

    // A file over the read threshold falls back to the numbered Markdown-ish
    // source lines: the notice names the reason and line work stays available.
    fileContent = [
      '# 大文件',
      '',
      '**粗体** 一行文本',
      ...Array.from({ length: 2100 }, (_, index) => `第 ${index} 行 ${'x'.repeat(1000)}`),
    ].join('\n')
    await page.getByTestId('cwi-more').click()
    await page.getByTestId('cwi-menu-refresh').click()
    // Layout of 2 MB in the DOM is slow on purpose; attached is the branch
    // check, and the visible notice text is read without forcing innerText.
    await page.getByTestId('cwi-md-fallback').waitFor({ state: 'attached', timeout: 60_000 })
    assert.match(await page.getByTestId('cwi-md-fallback').textContent(), /2 MB/)
    assert.equal(await page.getByTestId('cwi-md-read').count(), 0)

    await page.unroute('**/api/cowork.artifact.file*')
    await page.getByTestId('cwi-more').click()
    await page.getByTestId('cwi-menu-refresh').click()
    await reading.filter({ hasText: '第一段：逐行批注。' }).waitFor({ timeout: 15_000 })
    await page.getByTestId('cwi-back').click()
    await page.getByTestId('cwi-viewer').waitFor({ state: 'detached', timeout: 10_000 })
    // Restore the seeded bytes: the draft-gate step saved an extra line.
    await writeFile(join(fixtures.primary.repoPath, BROWSER_SPEC_PATH), BROWSER_SPEC, 'utf8')
    await backToTopicTab(page)
  } finally {
    await page.unroute('**/api/cowork.artifact.file*').catch(() => {})
    await page.unroute('**/api/cowork.artifact.edit*').catch(() => {})
    await page.unroute('**/api/cowork.artifact.comment*').catch(() => {})
    await page.unroute('**/api/cowork.artifact.comments*').catch(() => {})
    await new Promise((resolve) => { imageServer.close(resolve) })
  }
}

async function scenarioWorkItemTypes(page) {
  await ensurePanel(page)
  await ensureTopicList(page)
  await openWorkItemTab(page)
  const card = await artifactCard(page)

  const diagramSource = 'flowchart LR\n  A[开始] --> B[结束]\n  B --> C[完成]\n'
  const htmlSource = '<!doctype html><html><body><h1 id="title">静态标题</h1><script>document.getElementById("title").textContent = "脚本已运行"</script></body></html>'
  const canvasSource = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    source: 'cowork-browser-fixture',
    elements: [{
      id: 'rect-browser-1', type: 'rectangle', x: 20, y: 20, width: 140, height: 80,
      angle: 0, strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'hachure',
      strokeWidth: 2, strokeStyle: 'solid', roughness: 1, opacity: 100, groupIds: [],
      frameId: null, roundness: null, seed: 1, version: 1, versionNonce: 1, isDeleted: false,
      boundElements: null, updated: 1, link: null, locked: false,
    }],
    appState: { viewBackgroundColor: '#ffffff' },
    files: {},
  })
  const cases = [
    { type: 'diagram', path: 'docs/browser-diagram.mmd', mediaType: 'text/plain', content: diagramSource, title: '浏览器图表' },
    { type: 'html', path: 'docs/browser-page.html', mediaType: 'text/html', content: htmlSource, title: '浏览器网页' },
    { type: 'canvas', path: 'docs/browser-canvas.excalidraw', mediaType: 'application/json', content: canvasSource, title: '浏览器画布' },
  ]
  let current = cases[0]
  let currentRecord = null

  const patchRecord = (record) => {
    record.type = current.type
    record.title = current.title
    record.primaryPath = current.path
    record.files = [{
      ...record.files[0],
      path: current.path,
      mediaType: current.mediaType,
      editable: true,
      size: Buffer.byteLength(current.content, 'utf8'),
      sha256: '',
    }]
    currentRecord = record
    return record
  }
  await page.route('**/api/cowork.artifact.detail*', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    body.record = patchRecord(body.record)
    await route.fulfill({ response, json: body })
  })
  // Viewing a work item records status through a second response; keep that
  // response on the same mocked type as detail so it cannot overwrite the
  // scenario's artifact family with the real text fixture.
  await page.route('**/api/cowork.artifact.status*', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    body.record = patchRecord(body.record)
    await route.fulfill({ response, json: body })
  })
  await page.route('**/api/cowork.artifact.file*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        artifactId: BROWSER_ARTIFACT,
        path: current.path,
        mediaType: current.mediaType,
        content: current.content,
        size: Buffer.byteLength(current.content, 'utf8'),
        sha256: '',
        revision: 1,
        fsVersion: 'fixture-version',
      }),
    })
  })

  let editRevision = 1
  await page.route('**/api/cowork.artifact.edit*', async (route) => {
    const body = route.request().postDataJSON()
    const bytes = Buffer.byteLength(body.content, 'utf8')
    editRevision += 1
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        path: body.path,
        content: body.content,
        revision: editRevision,
        fsVersion: `fixture-edit-${String(editRevision)}`,
        merged: false,
        record: {
          ...currentRecord,
          revision: editRevision,
          updatedAt: new Date().toISOString(),
          files: (currentRecord?.files ?? []).map(file => ({
            ...file,
            revision: editRevision,
            size: bytes,
          })),
        },
      }),
    })
  })

  try {
    // 图表: SVG preview, source lines, and the plain source editor.
    current = cases[0]
    await card.click()
    await page.getByTestId('cwi-viewer').waitFor({ timeout: 15_000 })
    await waitForDocKind(page, 'diagram')
    assert.equal(await page.getByTestId('cwi-doc-view').getAttribute('data-kind'), 'diagram')
    const diagram = page.getByTestId('cwi-diagram')
    await diagram.waitFor({ timeout: 15_000 })
    assert.match(await diagram.evaluate(element => element.textContent ?? ''), /开始/)
    assert.equal(await diagram.locator('svg').count(), 1)
    await assertSourceText(page, /flowchart LR/)
    // The numbered source keeps line picking, the range bar, keyboard
    // annotation, and line pins usable for non-Markdown families.
    await page.locator('[data-testid="cwi-line"][data-line="1"]').click()
    // The floating entry replaced the old selection bar; Escape dismisses it.
    const sourceEntry = page.locator('.cwi-annotate-pop')
    await sourceEntry.waitFor({ timeout: 10_000 })
    assert.match(await sourceEntry.locator('.cwi-annotate-range').innerText(), /第 1 行/)
    assert.equal(await page.getByTestId('cwi-annotate').isDisabled(), false)
    await page.keyboard.press('Escape')
    await sourceEntry.waitFor({ state: 'detached', timeout: 5_000 })
    assert.equal(await page.locator('.cwi-selection-bar').count(), 0)
    await page.getByTestId('cwi-lines').focus()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('data-testid') === 'cwi-composer',
      undefined,
      { timeout: 10_000 },
    )
    assert.match(await page.getByTestId('cwi-rail').innerText(), /第 2 行/)
    await page.getByTestId('cwi-rail').getByRole('button', { name: '取消位置' }).click()
    await page.getByTestId('cwi-line-pin').first().click()
    assert.equal(await page.locator('[data-testid="cwi-thread"][data-selected="true"]').count(), 1)
    await toggleTextEditing(page)
    await closeViewerAndReopenList(page)

    // Invalid Mermaid keeps the source reachable and names the failing position.
    current = { type: 'diagram', path: 'docs/browser-broken.mmd', mediaType: 'text/plain', content: 'flowchart LR\n  A -->\n', title: '损坏图表' }
    await card.click()
    await page.getByTestId('cwi-viewer').waitFor({ timeout: 15_000 })
    await page.getByTestId('cwi-diagram-error').waitFor({ timeout: 15_000 })
    assert.match(await page.getByTestId('cwi-diagram-error').innerText(), /图表无法渲染/)
    await page.getByTestId('cwi-mode').click()
    await page.locator('[data-testid="cwi-line"][data-line="1"]').waitFor()
    await page.getByTestId('cwi-back').click()
    await page.getByTestId('cwi-viewer').waitFor({ state: 'detached' })
    await openWorkItemTab(page)

    // HTML: static preview does not run the page script; interactive preview does.
    current = cases[1]
    await card.click()
    await page.getByTestId('cwi-viewer').waitFor({ timeout: 15_000 })
    await waitForDocKind(page, 'html')
    assert.equal(await page.getByTestId('cwi-doc-view').getAttribute('data-kind'), 'html')
    await page.getByTestId('cwi-html-frame').waitFor()
    assert.equal(await page.getByTestId('cwi-html-frame').getAttribute('data-interactive'), 'false')
    const staticFrame = page.frameLocator('[data-testid="cwi-html-frame"]')
    await staticFrame.locator('#title').waitFor({ timeout: 10_000 })
    assert.equal(await staticFrame.locator('#title').innerText(), '静态标题')
    await page.getByTestId('cwi-html-interactive').click()
    assert.equal(await page.getByTestId('cwi-html-frame').getAttribute('data-interactive'), 'true')
    assert.equal(await page.getByTestId('cwi-html-frame').getAttribute('sandbox'), 'allow-scripts')
    const interactiveFrame = page.frameLocator('[data-testid="cwi-html-frame"]')
    await interactiveFrame.locator('#title').filter({ hasText: '脚本已运行' }).waitFor({ timeout: 10_000 })
    await toggleTextEditing(page)
    await closeViewerAndReopenList(page)

    // 画布: Excalidraw mounts read-only, switches to edit, and the JSON source stays readable.
    current = cases[2]
    await card.click()
    await page.getByTestId('cwi-viewer').waitFor({ timeout: 15_000 })
    await waitForDocKind(page, 'canvas')
    assert.equal(await page.getByTestId('cwi-doc-view').getAttribute('data-kind'), 'canvas')
    const canvas = page.getByTestId('cwi-canvas')
    await canvas.waitFor({ timeout: 15_000 })
    assert.equal(await canvas.getAttribute('data-editable'), 'false')
    await canvas.locator('.excalidraw').waitFor({ timeout: 15_000 })
    // Entering edit mode holds the whole file: presence is reported before the
    // user changes any scene content.
    const presence = page.waitForRequest((request) => {
      try {
        return request.method() === 'POST' && new URL(request.url()).pathname === '/api/cowork.artifact.presence'
      } catch {
        return false
      }
    }, { timeout: 10_000 })
    await page.getByTestId('cwi-edit').click()
    assert.equal(await page.getByTestId('cwi-canvas').getAttribute('data-editable'), 'true')
    const presenceBody = (await presence).postDataJSON()
    assert.equal(presenceBody.path, 'docs/browser-canvas.excalidraw')
    assert.equal(presenceBody.ranges?.[0]?.startLine, 1)
    assert.ok(presenceBody.ranges?.[0]?.endLine >= 1)

    // A rectangle drawn by hand serializes and saves; a second save must keep
    // the same Excalidraw instance (and its undo history).
    const canvasBox = await page.getByTestId('cwi-canvas').boundingBox()
    assert.notEqual(canvasBox, null)
    await page.mouse.click(canvasBox.x + 80, canvasBox.y + 80)
    await page.keyboard.press('r')
    await page.mouse.move(canvasBox.x + 120, canvasBox.y + 120)
    await page.mouse.down()
    await page.mouse.move(canvasBox.x + 240, canvasBox.y + 200, { steps: 6 })
    await page.mouse.up()
    await page.getByTestId('cwi-save-state').filter({ hasText: '已保存 · r2' }).waitFor({ timeout: 10_000 })
    await page.locator('.excalidraw').evaluate((element) => { element.dataset.cwiKeep = '1' })
    await page.keyboard.press('r')
    await page.mouse.move(canvasBox.x + 280, canvasBox.y + 120)
    await page.mouse.down()
    await page.mouse.move(canvasBox.x + 380, canvasBox.y + 200, { steps: 6 })
    await page.mouse.up()
    await page.getByTestId('cwi-save-state').filter({ hasText: '已保存 · r3' }).waitFor({ timeout: 10_000 })
    assert.equal(await page.locator('.excalidraw').evaluate((element) => element.dataset.cwiKeep), '1')
    await page.getByTestId('cwi-edit').click()
    await assertSourceText(page, /excalidraw/)
    await closeViewerAndReopenList(page)

    // A broken scene explains itself and falls back to the source editor.
    current = { type: 'canvas', path: 'docs/browser-broken.excalidraw', mediaType: 'application/json', content: '{"type":"excalidraw"}', title: '损坏画布' }
    await card.click()
    await page.getByTestId('cwi-viewer').waitFor({ timeout: 15_000 })
    await page.getByTestId('cwi-canvas-error').waitFor({ timeout: 15_000 })
    assert.match(await page.getByTestId('cwi-canvas-error').innerText(), /elements/)
    await toggleTextEditing(page)
    await page.getByTestId('cwi-back').click()
    await page.getByTestId('cwi-viewer').waitFor({ state: 'detached' })
  } finally {
    await page.unroute('**/api/cowork.artifact.detail*')
    await page.unroute('**/api/cowork.artifact.status*')
    await page.unroute('**/api/cowork.artifact.file*')
    await page.unroute('**/api/cowork.artifact.edit*')
  }
  await backToTopicTab(page)
}

/**
 * The numbered source surface's annotation entry points.
 *
 * A line click, a real text selection, a right click, and the context-menu key
 * all open the same floating entry with the same range mapping, the entry's
 * button hands that range to the composer, and the inline fallback covers the
 * unmeasured line list.
 */
async function scenarioWorkItemSourceAnnotate(page) {
  await ensurePanel(page)
  await ensureTopicList(page)
  await openWorkItemTab(page)
  const card = await artifactCard(page)
  const sourcePath = 'docs/browser-source.csv'
  const sourceContent = 'name,qty\nalpha,1\nbeta,2\ngamma,3\ndelta,4\nepsilon,5\n'
  const patchSource = (record) => {
    record.type = 'table'
    record.title = '浏览器源码批注'
    record.primaryPath = sourcePath
    record.files = [{
      ...record.files[0],
      path: sourcePath,
      mediaType: 'text/csv',
      editable: true,
      size: Buffer.byteLength(sourceContent, 'utf8'),
      sha256: '',
    }]
    return record
  }
  await page.route('**/api/cowork.artifact.detail*', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    body.record = patchSource(body.record)
    await route.fulfill({ response, json: body })
  })
  // Viewing records status through a second response; keep it on the same
  // family, or the real text fixture overwrites this scenario's source viewer.
  await page.route('**/api/cowork.artifact.status*', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    body.record = patchSource(body.record)
    await route.fulfill({ response, json: body })
  })
  await page.route('**/api/cowork.artifact.file*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        artifactId: BROWSER_ARTIFACT,
        path: sourcePath,
        mediaType: 'text/csv',
        content: sourceContent,
        size: Buffer.byteLength(sourceContent, 'utf8'),
        sha256: '',
        revision: 1,
        fsVersion: 'fixture-source',
      }),
    })
  })
  try {
    await card.click()
    await page.getByTestId('cwi-viewer').waitFor({ timeout: 15_000 })
    await waitForDocKind(page, 'source')
    assert.equal(await page.getByTestId('cwi-doc-view').getAttribute('data-kind'), 'source')
    const line = (number) => page.locator(`[data-testid="cwi-line"][data-line="${String(number)}"]`)
    await line(1).waitFor({ timeout: 15_000 })
    assert.match(await page.getByTestId('cwi-lines').innerText(), /epsilon,5/)
    const pop = page.getByTestId('cwi-annotate-pop')
    const annotateWithPop = async () => {
      await pop.getByTestId('cwi-annotate').click()
      await waitForComposerFocus(page)
    }

    // A line click opens the entry for that line; its button maps the range
    // into the composer, which is where the comment is written.
    await line(2).click()
    await pop.waitFor({ timeout: 10_000 })
    assert.match(await pop.innerText(), /第 2 行/)
    await annotateWithPop()
    assert.match(await page.getByTestId('cwi-rail').innerText(), /第 2 行/)
    await page.getByTestId('cwi-rail').getByRole('button', { name: '取消位置' }).click()
    await dismissSourceEntry(page)

    // A text selection across two lines wins over the click target: the entry
    // carries that range, and both a right click and the menu key reuse it
    // instead of mapping a single line.
    await showSourceRange(page, { line: 3, text: 'beta' }, { line: 4, text: 'gamma' }, '第 3–4 行')
    // The entry floats over the lines below the selection, so the press is
    // dispatched at the row instead of through a pointer position.
    await line(5).dispatchEvent('contextmenu')
    assert.match(await pop.innerText(), /第 3–4 行/)
    await page.getByTestId('cwi-lines').focus()
    await page.keyboard.press('Shift+F10')
    assert.match(await pop.innerText(), /第 3–4 行/)
    await annotateWithPop()
    const quote = page.getByTestId('cwi-selected-text')
    await quote.waitFor({ timeout: 10_000 })
    assert.match(await quote.innerText(), /beta/)
    await page.getByTestId('cwi-rail').getByRole('button', { name: '取消位置' }).click()
    await dismissSourceEntry(page)

    // Without a selection a right click annotates the line under the pointer,
    // and a right click outside the list opens nothing.
    await line(5).dispatchEvent('contextmenu')
    await pop.waitFor({ timeout: 10_000 })
    assert.match(await pop.innerText(), /第 5 行/)
    await page.keyboard.press('Escape')
    await pop.waitFor({ state: 'detached', timeout: 10_000 })
    await page.getByTestId('cwi-file-head').dispatchEvent('contextmenu')
    await settleFrames(page)
    assert.equal(await pop.count(), 0)

    // The menu key opens the entry for the keyboard-active line and moves focus
    // into it; from outside the list the same key opens nothing.
    await page.getByTestId('cwi-lines').focus()
    const activeBefore = Number(
      await page.locator('[data-line][data-active="true"]').first().getAttribute('data-line'),
    )
    await page.keyboard.press('ArrowDown')
    const expectedLine = Math.min(6, activeBefore + 1)
    await page.keyboard.press('Shift+F10')
    await pop.waitFor({ timeout: 10_000 })
    assert.match(await pop.innerText(), new RegExp(`第 ${String(expectedLine)} 行`))
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('data-testid') === 'cwi-annotate',
      undefined,
      { timeout: 10_000 },
    )
    // The entry keeps the menu-key path alive while it owns focus.
    await page.keyboard.press('Shift+F10')
    assert.match(await pop.innerText(), new RegExp(`第 ${String(expectedLine)} 行`))
    await page.keyboard.press('Escape')
    await pop.waitFor({ state: 'detached', timeout: 10_000 })
    await page.getByTestId('cwi-composer').focus()
    await page.keyboard.press('Shift+F10')
    await settleFrames(page)
    assert.equal(await pop.count(), 0)

    // A text selection inside the hidden document maps its lines but measures
    // no rectangle, so it must not resurrect the floating entry.
    const viewTab = (label) => page.getByTestId('cwi-view-tab').filter({ hasText: label })
    await line(2).click()
    await pop.waitFor({ timeout: 10_000 })
    await viewTab('附件').focus()
    await page.keyboard.press('Enter')
    await page.getByTestId('cwi-attachments').waitFor({ timeout: 10_000 })
    await selectSourceRange(page, { line: 3, text: 'beta' }, { line: 3, text: 'beta' })
    await settleFrames(page)
    assert.equal(await pop.count(), 0)
    await page.evaluate(() => window.getSelection()?.removeAllRanges())
    await settleFrames(page)
    await viewTab('文档').focus()
    await page.keyboard.press('Enter')

    // The inline fallback: with the rows carried outside the layout the list has
    // no usable rectangle, so the surface offers the range's last line as a
    // button instead of the floating entry. Squeezing the rows stands in for the
    // detached or unmeasured list this fallback exists for.
    const viewport = page.viewportSize()
    assert.notEqual(viewport, null)
    const squeeze = await page.addStyleTag({
      content: '.cwi-lines .cwi-line { height: 0; min-height: 0; padding-top: 0; padding-bottom: 0; overflow: visible; }',
    })
    await page.setViewportSize({ width: viewport.width - 20, height: viewport.height })
    await settleFrames(page)
    assert.equal(await pop.count(), 0)
    const inline = page.locator('[data-testid="cwi-line"][data-line="2"] [data-testid="cwi-line-annotate"]')
    await inline.waitFor({ timeout: 10_000 })
    assert.match(await inline.getAttribute('aria-label'), /批注所选内容/)
    await inline.focus()
    await page.keyboard.press('Enter')
    await waitForComposerFocus(page)
    assert.match(await page.getByTestId('cwi-rail').innerText(), /第 2 行/)
    // Once the list measures again the next refresh returns the floating entry.
    await squeeze.evaluate((element) => { element.remove() })
    await page.setViewportSize(viewport)
    await pop.waitFor({ timeout: 10_000 })
    assert.match(await pop.innerText(), /第 2 行/)
    await page.getByTestId('cwi-rail').getByRole('button', { name: '取消位置' }).click()
  } finally {
    await page.unroute('**/api/cowork.artifact.detail*')
    await page.unroute('**/api/cowork.artifact.status*')
    await page.unroute('**/api/cowork.artifact.file*')
  }
  await page.getByTestId('cwi-back').click()
  await page.getByTestId('cwi-viewer').waitFor({ state: 'detached', timeout: 10_000 })
  await backToTopicTab(page)
}

/** Run the reading journeys in their seeded order. */
export async function runWorkItemCore(page, fixtures) {
  await check('the read-only work-item chain persists one anchored comment through resolve and reopen', () => scenarioWorkItemChain(page))
  await check('the Markdown reading surface renders blocks, pins, selection annotate, drafts, and frontmatter', () => scenarioWorkItemMarkdown(page, fixtures))
  await check('the work-item type viewers render diagrams, HTML, canvas, and the unsupported fallback', () => scenarioWorkItemTypes(page))
  await check('the source view annotates lines and survives the reading/source switch', () => scenarioWorkItemSourceAnnotate(page))
}
