/** Shared page helpers for the browser journey modules. */
import assert from 'node:assert/strict'
import { BROWSER_ARTIFACT } from '../fixtures.mjs'

/** Named panel routes the journey scenarios exercise. */
export const PATH_RESOLVE = '/api/cowork.topic.resolve'
export const PATH_REOPEN = '/api/cowork.topic.reopen'
export const PATH_INBOX = '/api/cowork.inbox'
export const PATH_INBOX_RESOLVE = '/api/cowork.inbox.resolve'
export const PATH_INBOX_OPEN = '/api/cowork.inbox.open'
export const PATH_OVERVIEW = '/api/cowork.overview'

/** State the chain scenario creates and the post-reload scenario reads. */
export const chainState = { threadId: null }

/** Wait for one POST response by pathname. */
export function waitForPost(page, path) {
  return page.waitForResponse((response) => {
    try {
      return new URL(response.url()).pathname === path && response.request().method() === 'POST'
    } catch {
      return false
    }
  })
}

/**
 * The visible panel root, after ensuring the right-sidebar tab is open.
 *
 * A session switch can land between the visibility check and the tab open, and
 * the host may close the right sidebar for the new session. Re-check the end
 * state and open the tab again instead of trusting one click.
 */
export function isPanelVisible(panel) {
  return panel.isVisible().catch(() => false)
}

/** Click the footer entry when it is on screen; it is the only tab opener. */
export async function openPanelTab(page) {
  const footer = page.getByRole('button', { name: '打开 Cowork 面板' })
  if (!(await footer.isVisible().catch(() => false))) return
  await footer.click({ timeout: 5_000 }).catch(() => {})
}

export async function ensurePanel(page) {
  const panel = page.getByTestId('cw-panel')
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (await isPanelVisible(panel)) return panel
    await openPanelTab(page)
    const remaining = Math.max(1, deadline - Date.now())
    const settled = await panel.waitFor({ timeout: Math.min(2_000, remaining) }).then(() => true).catch(() => false)
    if (settled) return panel
  }
  throw new Error('the Cowork panel did not become visible within 20s')
}

/**
 * Click the panel refresh action after the right sidebar settles.
 *
 * A session switch can close the sidebar after `ensurePanel` observed the old
 * panel; reopening and retrying the click follows that transition without a
 * fixed wait.
 */
export async function refreshCowork(page) {
  const refresh = page.getByRole('button', { name: '刷新 Cowork 项目' })
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await ensurePanel(page)
    try {
      await refresh.click({ timeout: 5_000 })
      return
    } catch {
      // The host closed the sidebar while the new session was becoming active.
    }
  }
  throw new Error('the Cowork refresh action did not appear')
}

/** Wait until the first overview read painted either groups or an error/empty surface. */
export async function waitForOverview(page) {
  await page.locator('.cw-group, .cw-notice').first().waitFor({ timeout: 15_000 })
}

/** Leave the narrow inbox focus pane and wait for the topic list. */
export async function ensureTopicList(page) {
  const back = page.getByTestId('cw-inbox-back')
  if (await back.isVisible().catch(() => false)) await back.click()
  await waitForOverview(page)
}

/** Open the narrow-layout inbox focus pane when the banner is present. */
export async function ensureInboxVisible(page) {
  const focus = page.getByTestId('cw-inbox-focus')
  if (await focus.isVisible().catch(() => false)) return focus
  const banner = page.getByTestId('cw-needs-you-banner')
  if (await banner.isVisible().catch(() => false)) {
    await banner.click()
    await focus.waitFor({ timeout: 10_000 })
    return focus
  }
  await page.getByTestId('cw-inbox').waitFor({ timeout: 10_000 })
  return null
}

/** A request row by stable fixture id. */
export function requestRow(page, requestId) {
  return page.locator(`[data-testid="cw-inbox-item"][data-request-id="${requestId}"]`)
}

/** Resolve one request through its card button and return the HTTP response. */
export async function resolveRequest(page, requestId, action, prepare) {
  const row = requestRow(page, requestId)
  await row.waitFor({ timeout: 10_000 })
  if (prepare !== undefined) await prepare(row)
  const responsePromise = waitForPost(page, PATH_INBOX_RESOLVE)
  await row.locator(`[data-testid="cw-inbox-action"][data-action="${action}"]`).click()
  return responsePromise
}

/** One menu action: open the card menu, focus its item, press Enter. */
export async function runCardMenu(page, topicId, expectedPath) {
  const card = page.locator(`.cw-card[data-topic-id="${topicId}"]`)
  await card.locator('.cw-card-more').click()
  const menu = card.locator('.cw-card-menu')
  await menu.waitFor({ timeout: 5_000 })
  await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menuitem')
  const responsePromise = waitForPost(page, expectedPath)
  await page.keyboard.press('Enter')
  return responsePromise
}

/**
 * Read the CodeMirror document text from its rendered lines.
 *
 * The lane's fixtures are short, so every line is rendered; CodeMirror
 * virtualizes long documents and would only expose the viewport here.
 */
export function editorText(page) {
  return page.getByTestId('cwi-editor').evaluate(element =>
    Array.from(element.querySelectorAll('.cm-line')).map(line => line.textContent ?? '').join('\n'))
}

/** Replace the whole editor document through the real browser input path. */
export async function fillEditor(page, text) {
  await page.getByTestId('cwi-editor').fill(text)
}

/**
 * Trigger the viewer's menu refresh and wait for the load it restarts
 * (detail → file → comments → first-view status).
 *
 * The load's completion resets the viewer to reading mode. A caller that opens
 * an editor, a preview, or another surface afterwards must wait for it, or the
 * late reset competes with the new surface.
 */
export async function refreshViewer(page) {
  await page.getByTestId('cwi-more').click()
  await page.getByTestId('cwi-menu').waitFor({ timeout: 5_000 })
  const detail = page.waitForResponse((response) => {
    try {
      const url = new URL(response.url())
      return url.pathname === '/api/cowork.artifact.detail' && response.request().method() === 'GET'
    } catch {
      return false
    }
  })
  const file = page.waitForResponse((response) => {
    try {
      const url = new URL(response.url())
      return url.pathname === '/api/cowork.artifact.file' && response.request().method() === 'GET'
    } catch {
      return false
    }
  })
  // The load's last step records the first-view status; by the time that
  // request is issued, the surface has already been reset.
  const status = page.waitForRequest((request) => {
    try {
      const url = new URL(request.url())
      return url.pathname === '/api/cowork.artifact.status' && request.method() === 'POST'
    } catch {
      return false
    }
  })
  await page.getByTestId('cwi-menu-refresh').click()
  await page.getByTestId('cwi-menu').waitFor({ state: 'detached', timeout: 5_000 })
  await detail
  await file
  await page.waitForResponse((response) => {
    try {
      return new URL(response.url()).pathname === '/api/cowork.artifact.comments'
        && response.request().method() === 'GET'
    } catch {
      return false
    }
  }, { timeout: 10_000 })
  await status
}

/**
 * Start one deterministic conversation in the selected Session.
 *
 * A Session is blank until its first prompt, and the host renders no
 * conversation view (and no view tabs) for a blank Session. The work-item tab
 * therefore needs a started conversation, exactly like a real user switching
 * away from the hero composer. The wait names the reply turn that completed
 * instead of sleeping; the default matches the lanes whose scripted provider
 * echoes the prompt, and a caller with a fixed reply passes it as
 * `expectedReply`.
 */
export async function engageSession(page, message, expectedReply = `收到：${message}`) {
  const input = page.locator('[data-composer-input][contenteditable="true"]').first()
  await input.waitFor({ timeout: 30_000 })
  await input.click()
  await page.keyboard.type(message)
  await page.keyboard.press('Enter')
  await page.getByText(expectedReply, { exact: false }).first().waitFor({ timeout: 60_000 })
}

/** Wait for a Session creation triggered by `button` and return its host id. */
export async function createSessionVia(page, button) {
  const [created] = await Promise.all([
    page.waitForResponse((response) => {
      try {
        return new URL(response.url()).pathname === '/api/session/create'
      } catch {
        return false
      }
    }),
    button.click(),
  ])
  return (await created.json()).result.value.sessionId
}

/** Create a Session in one workspace through the real sidebar action. */
export async function createSessionIn(page, workspaceId, repoLabel) {
  await page.locator(`[data-row-key="workspace:${workspaceId}"]`).hover()
  const create = page.locator(`button[aria-label*="${repoLabel}"][aria-label*="新建会话"]`)
  await create.waitFor({ state: 'visible', timeout: 10_000 })
  return createSessionVia(page, create)
}

/** The seeded artifact card in the work-item rail. */
export async function artifactCard(page) {
  const card = page.locator(`[data-testid="cwi-card"][data-artifact-id="${BROWSER_ARTIFACT}"]`)
  await card.waitFor({ timeout: 15_000 })
  return card
}

/** Open the seeded artifact and wait for the viewer title. */
export async function openArtifactViewer(page) {
  const card = await artifactCard(page)
  await card.click()
  await page.getByTestId('cwi-title').waitFor({ timeout: 15_000 })
  return card
}

/** Open the collapsed comment rail through its toolbar toggle. */
export async function openRail(page) {
  const rail = page.getByTestId('cwi-rail')
  if (await rail.isVisible().catch(() => false)) return rail
  await page.getByTestId('cwi-rail-toggle').click()
  await rail.waitFor({ timeout: 10_000 })
  return rail
}

/**
 * Enter one thread's session level from the list by clicking its summary card.
 * The list level is read-only: the composer and reply/toggle controls exist
 * only here.
 */
export async function enterThreadSession(page, card = page.locator('[data-testid="cwi-thread"]').first()) {
  // The summary card's quote button stops propagation; the plain summary text
  // is the part that selects the card.
  const summary = card.getByTestId('cwi-thread-summary')
  if (await summary.count() > 0) await summary.first().click()
  else await card.click({ position: { x: 12, y: 12 } })
  await page.getByTestId('cwi-rail-session').waitFor({ timeout: 10_000 })
}

/** Return from one thread's session to the rail's read-only list level. */
export async function backToRailList(page) {
  await page.getByTestId('cwi-rail-back').click()
  await page.getByTestId('cwi-rail-list').waitFor({ timeout: 10_000 })
}

/** The host tab strip buttons in the conversation header. */
export function viewTabs(page) {
  return page.locator('[data-conversation-tabs] button[role="tab"]')
}

/** The host composer seat inside the conversation scroll body. */
export function composerSeat(page) {
  return page.locator('[data-conversation-scroll] > [data-composer-seat]')
}

/** The Cowork tab button in the host tab strip. */
export function coworkTab(page) {
  return viewTabs(page).filter({ hasText: 'Cowork' })
}

/** The host's Chat tab; its label follows the host locale. */
export function chatTab(page) {
  return viewTabs(page).filter({ hasText: /对话|Chat/ }).first()
}

/** Open the work-item tab and return the rail locator. */
export async function openWorkItemTab(page) {
  await ensurePanel(page)
  await page.locator('[data-testid="cw-tab"][data-tab="work-items"]').click()
  const list = page.getByTestId('cwi-list')
  await list.waitFor({ timeout: 15_000 })
  return list
}

/** Leave the work-item tab for the topic tab the next scenario expects. */
export async function backToTopicTab(page) {
  await ensurePanel(page)
  await page.locator('[data-testid="cw-tab"][data-tab="topics"]').click()
  await waitForOverview(page)
}

/** Select one substring inside the rendered Markdown and wait for the entry. */
export async function selectReadingText(page, needle) {
  const found = await page.evaluate((text) => {
    const root = document.querySelector('[data-testid="cwi-md-read"]')
    if (root === null) return false
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const nodes = []
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) nodes.push(node)
    const target = nodes
      .map((node) => ({ node, index: node.textContent?.indexOf(text) ?? -1 }))
      .find((entry) => entry.index >= 0)
    if (target === undefined) return false
    const range = document.createRange()
    range.setStart(target.node, target.index)
    range.setEnd(target.node, target.index + text.length)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    return true
  }, needle)
  assert.equal(found, true, `reading text not found: ${needle}`)
  await page.getByTestId('cwi-md-selection').waitFor({ timeout: 10_000 })
}

/** Start a reading selection and report whether the entry is still absent. */
export async function selectReadingTextImmediately(page, needle) {
  return page.evaluate((text) => {
    const root = document.querySelector('[data-testid="cwi-md-read"]')
    if (root === null) return false
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const nodes = []
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) nodes.push(node)
    const target = nodes
      .map((node) => ({ node, index: node.textContent?.indexOf(text) ?? -1 }))
      .find((entry) => entry.index >= 0)
    if (target === undefined) return false
    const range = document.createRange()
    range.setStart(target.node, target.index)
    range.setEnd(target.node, target.index + text.length)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    // The entry is debounced, so it cannot exist in this same task.
    return document.querySelector('[data-testid="cwi-md-selection"]') === null
  }, needle)
}

/** Select from one substring through another, spanning rendered blocks. */
export async function selectReadingRange(page, startText, endText) {
  const found = await page.evaluate(({ start, end }) => {
    const root = document.querySelector('[data-testid="cwi-md-read"]')
    if (root === null) return false
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const nodes = []
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) nodes.push(node)
    const locate = (text) => {
      for (const node of nodes) {
        const index = node.textContent?.indexOf(text) ?? -1
        if (index >= 0) return { node, index }
      }
      return null
    }
    const matches = [locate(start), locate(end)]
    if (matches.some((match) => match === null)) return false
    const [first, last] = matches
    const range = document.createRange()
    range.setStart(first.node, first.index)
    range.setEnd(last.node, last.index + end.length)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    return true
  }, { start: startText, end: endText })
  assert.equal(found, true, `reading range not found: ${startText} … ${endText}`)
  await page.getByTestId('cwi-md-selection').waitFor({ timeout: 10_000 })
}

/** Select a range of numbered source lines the way a reader drags over them. */
export async function selectSourceRange(page, start, end) {
  const selected = await page.evaluate(({ from, to }) => {
    const textNodes = (line) => {
      const row = document.querySelector(`[data-testid="cwi-line"][data-line="${String(line)}"]`)
      if (row === null) return []
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
      const nodes = []
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) nodes.push(node)
      return nodes
    }
    const locate = (line, text) => {
      for (const node of textNodes(line)) {
        const index = node.textContent?.indexOf(text) ?? -1
        if (index >= 0) return { node, index }
      }
      return null
    }
    const first = locate(from.line, from.text)
    const last = locate(to.line, to.text)
    const selection = window.getSelection()
    if (first === null || last === null || selection === null) return false
    const range = document.createRange()
    range.setStart(first.node, first.index)
    range.setEnd(last.node, last.index + to.text.length)
    selection.removeAllRanges()
    selection.addRange(range)
    return true
  }, { from: start, to: end })
  assert.equal(selected, true, `source range not selectable: ${start.text} … ${end.text}`)
}

/**
 * Open the floating entry for a source range and wait for its range label.
 *
 * A scroll or resize collapses a browser text selection, so the scenario
 * re-applies the same range once when the entry did not survive the layout.
 */
export async function showSourceRange(page, start, end, label, attempt = 0) {
  await selectSourceRange(page, start, end)
  try {
    await page.waitForFunction(
      (expected) => document.querySelector('[data-testid="cwi-annotate-pop"]')?.textContent?.includes(expected) === true,
      label,
      { timeout: 10_000 },
    )
  } catch (error) {
    if (attempt >= 1) throw error
    await showSourceRange(page, start, end, label, attempt + 1)
  }
}

/** Dismiss the floating entry without touching the line selection state. */
export async function dismissSourceEntry(page) {
  await page.keyboard.press('Escape')
  await page.getByTestId('cwi-annotate-pop').waitFor({ state: 'detached', timeout: 10_000 })
}

/** Wait until the composer owns focus, the destination of every annotate entry. */
export async function waitForComposerFocus(page) {
  await page.waitForFunction(
    () => document.activeElement?.getAttribute('data-testid') === 'cwi-composer',
    undefined,
    { timeout: 10_000 },
  )
}

/** Let two animation frames pass so a React update from an input event lands. */
export async function settleFrames(page) {
  await page.evaluate(
    () => new Promise((resolve) => { requestAnimationFrame(() => { requestAnimationFrame(resolve) }) }),
  )
}

/** Wait for the document tab to switch to the requested artifact family. */
export async function waitForDocKind(page, kind) {
  await page.locator(`[data-testid="cwi-doc-view"][data-kind="${kind}"]`).waitFor({ timeout: 15_000 })
}

/** One attachment page row, addressed by its visible file name. */
export function attachmentRow(page, name) {
  return page.getByTestId('cwi-attachment-row').filter({ hasText: name })
}

/** Open the viewer's attachments tab and wait for its panel. */
export async function openAttachmentsTab(page) {
  await page.getByTestId('cwi-view-tab').filter({ hasText: '附件' }).click()
  await page.getByTestId('cwi-attachments').waitFor({ timeout: 10_000 })
}

/** Wait until the open preview image decoded and the stage sized it. */
export async function waitForPreviewImage(page) {
  const image = page.getByTestId('cwi-preview-image')
  await image.waitFor({ timeout: 15_000 })
  // The first frame renders a 1px placeholder until the stage is measured and
  // the natural size arrives; wait for the real composed size, not just decode.
  await page.waitForFunction(() => {
    const node = document.querySelector('[data-testid="cwi-preview-image"]')
    return node !== null && node.complete && node.naturalWidth > 0
      && Number.parseFloat(node.style.width) > 1
  }, undefined, { timeout: 15_000 })
  return image
}

/** The open preview's dialog, image, stage, and footer boxes in viewport pixels. */
export function previewMetrics(page) {
  return page.evaluate(() => {
    const boxOf = (selector) => {
      const node = document.querySelector(selector)
      if (node === null) return null
      const rect = node.getBoundingClientRect()
      return {
        left: rect.left, top: rect.top, width: rect.width, height: rect.height,
        right: rect.right, bottom: rect.bottom,
      }
    }
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      dialog: boxOf('[data-testid="cwi-preview-dialog"]'),
      image: boxOf('[data-testid="cwi-preview-image"]'),
      text: boxOf('[data-testid="cwi-preview-text"]'),
      stage: boxOf('.cwi-preview-stage'),
      footer: boxOf('.cwi-preview-foot'),
    }
  })
}

/** Assert the dialog follows the §9.2 viewport formula and return its metrics. */
export async function assertPreviewCoversViewport(page, padding) {
  const metrics = await previewMetrics(page)
  assert.ok(metrics.dialog !== null, 'the preview dialog is open')
  const expectedWidth = Math.min(metrics.viewport.width - padding, 1600)
  const expectedHeight = Math.min(metrics.viewport.height - padding, 1100)
  assert.ok(
    Math.abs(metrics.dialog.width - expectedWidth) <= 2,
    `preview width ${metrics.dialog.width} != ${expectedWidth}`,
  )
  assert.ok(
    Math.abs(metrics.dialog.height - expectedHeight) <= 2,
    `preview height ${metrics.dialog.height} != ${expectedHeight}`,
  )
  return metrics
}


/** Wait until the element that opened the preview owns focus again. */
export async function waitForFocusIdentity(page, identity) {
  await page.waitForFunction((expected) => {
    const active = document.activeElement
    if (active === null) return false
    const actual = active.getAttribute('aria-label') ?? active.getAttribute('data-testid') ?? active.tagName
    return actual === expected
  }, identity, { timeout: 5_000 })
}

/** Assert a group of elements is reachable with Tab (tabIndex >= 0). */
export function assertTabbable(values, label) {
  assert.ok(values.length > 0 && values.every(index => index >= 0), `${label} must be tabbable`)
}

/** The outline a focused element renders. */
export async function outlineOf(locator) {
  return locator.evaluate((element) => {
    const style = getComputedStyle(element)
    return { style: style.outlineStyle, width: style.outlineWidth }
  })
}

/** Assert one focused element shows an outline ring, not only a colour change. */
export function assertRing(ring, label) {
  assert.notEqual(ring.style, 'none', `${label} needs an outline`)
  assert.notEqual(ring.width, '0px')
}

/** Wait for one comments request with the given `before` cursor (null = first page). */
export function waitForCommentsPage(page, before, timeout = 15_000) {
  return page.waitForRequest((request) => {
    try {
      const url = new URL(request.url())
      return url.pathname === '/api/cowork.artifact.comments' && url.searchParams.get('before') === before
    } catch {
      return false
    }
  }, { timeout })
}

/** Open the seeded work item viewer and wait for its first line. */
export async function openWorkItemViewer(page) {
  await page.locator(`[data-testid="cwi-card"][data-artifact-id="${BROWSER_ARTIFACT}"]`).click()
  await page.getByTestId('cwi-viewer').waitFor({ timeout: 15_000 })
  await page.getByTestId('cwi-md-read').waitFor({ timeout: 15_000 })
}
