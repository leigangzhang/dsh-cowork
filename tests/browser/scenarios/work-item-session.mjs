/** Work-item entry journeys: the view tab, cross-session previews, and the rail list. */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import {
  BROWSER_ARTIFACT,
  BROWSER_SPEC_PATH,
  BROWSER_TOPICS,
} from '../fixtures.mjs'
import {
  artifactCard,
  backToRailList,
  backToTopicTab,
  chatTab,
  composerSeat,
  coworkTab,
  createSessionIn,
  engageSession,
  ensurePanel,
  ensureTopicList,
  enterThreadSession,
  openArtifactViewer,
  openRail,
  openWorkItemTab,
  selectReadingText,
  viewTabs,
  waitForOverview,
} from './shared.mjs'
import {
  CONFIRMED_ARTIFACT,
  GHOST_OWNER,
  INJECTED_LIST_ROWS,
  OTHER_ARTIFACT,
  injectListRows,
  injectedRowFor,
  listRequestIsFiltered,
  railWidthSettledInContainer,
} from './work-item-support.mjs'

/**
 * The work-item view tab integration: opening registers the tab, the viewer
 * occupies the conversation area, and closing removes the tab again.
 *
 * The host renders view tabs only for a started conversation, so this scenario
 * relies on the lane's initial engagement turn. The composer assertion is the
 * regression net for the host's DOM hooks changing underneath the CSS rule.
 */
async function scenarioWorkItemViewTab(page) {
  const list = await openWorkItemTab(page)
  const card = await artifactCard(page)

  // The rail starts with the document-only layout; the tab appears only now.
  assert.equal(await page.getByTestId('cwi-rail').isHidden(), true, 'the rail starts collapsed')
  assert.equal(await coworkTab(page).count(), 0, 'no Cowork tab before a work item is open')

  await card.click()
  const viewer = page.getByTestId('cwi-viewer')
  await viewer.waitFor({ timeout: 15_000 })
  await page.getByTestId('cwi-title').waitFor({ timeout: 15_000 })

  // T1: the host tab strip gains the Cowork tab and selects it. Other host
  // views (trajectory here, context/fleet on a user host) stay untouched.
  const tabs = viewTabs(page)
  await tabs.first().waitFor({ timeout: 10_000 })
  assert.ok(await tabs.count() >= 2)
  assert.equal(await page.locator('[data-conversation-tabs] [aria-selected="true"]').count(), 1)
  const cowork = coworkTab(page)
  assert.equal((await cowork.innerText()).trim(), 'Cowork')
  assert.equal(await cowork.getAttribute('aria-selected'), 'true')
  assert.equal(await chatTab(page).getAttribute('aria-selected'), 'false')

  // T13: the viewer draws no second breadcrumb line.
  assert.equal(await page.getByTestId('cwi-crumbs').count(), 0)

  // T10: the conversation composer is hidden while the Cowork view is active
  // and the footer stays visible at the viewer's bottom edge.
  assert.equal(await composerSeat(page).evaluate(element => getComputedStyle(element).display), 'none')
  assert.equal(await page.getByTestId('cwi-viewer-footer').isVisible(), true)

  // T14: the rail is collapsed and the toolbar toggle expands it.
  const toggle = page.getByTestId('cwi-rail-toggle')
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(await page.getByTestId('cwi-rail').isHidden(), true)
  await openRail(page)
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
  await toggle.click()
  assert.equal(await page.getByTestId('cwi-rail').isHidden(), true)

  // Chat is reachable without closing the work item; the composer returns and
  // switching back keeps the same open document.
  await chatTab(page).click()
  await viewer.waitFor({ state: 'detached', timeout: 10_000 })
  assert.notEqual(await composerSeat(page).evaluate(element => getComputedStyle(element).display), 'none')
  assert.equal(await page.getByTestId('cwi-rail').count(), 0)
  await coworkTab(page).click()
  await viewer.waitFor({ timeout: 10_000 })
  assert.equal(await page.getByTestId('cwi-title').innerText(), '浏览器交付物')
  // A remount returns to the default projection: the rail is collapsed again.
  assert.equal(await page.getByTestId('cwi-rail').isHidden(), true)
  assert.equal(await page.getByTestId('cwi-rail-toggle').getAttribute('aria-expanded'), 'false')

  // T2: closing disposes the registration; the plugin tab disappears and the
  // composer is usable again.
  await page.getByTestId('cwi-back').click()
  await viewer.waitFor({ state: 'detached', timeout: 10_000 })
  assert.equal(await coworkTab(page).count(), 0)
  // Other host views keep the strip: it falls back to Chat instead of vanishing.
  assert.equal(await chatTab(page).getAttribute('aria-selected'), 'true')
  assert.notEqual(await composerSeat(page).evaluate(element => getComputedStyle(element).display), 'none')
  await list.waitFor()
  await backToTopicTab(page)
}

/**
 * Opening a work item from a blank Session fails visibly in the rail.
 *
 * The host renders no conversation view for a blank Session (no tab strip, no
 * view area), so the tab activation cannot succeed. The rail must say so and
 * offer a retry instead of silently staying on Chat; the item stays open and
 * appears as soon as a started Session is selected.
 */
async function scenarioWorkItemTabFailure(page, fixtures) {
  const blankSessionId = await createSessionIn(page, fixtures.primaryWorkspaceId, 'primary-repo')
  assert.notEqual(blankSessionId, fixtures.primarySessionId)

  await ensurePanel(page)
  await page.locator('[data-testid="cw-tab"][data-tab="work-items"]').click()
  const card = await artifactCard(page)
  await card.click()
  const failure = page.getByTestId('cwi-list-switch-error')
  await failure.waitFor({ timeout: 20_000 })
  assert.match(await failure.innerText(), /没有找到「Cowork」会话标签/)
  assert.equal(await page.getByTestId('cwi-viewer').count(), 0)

  // The retry re-attempts the bounded activation and reports the same reason.
  await page.getByTestId('cwi-list-switch-retry').click()
  await failure.waitFor({ timeout: 20_000 })
  assert.match(await failure.innerText(), /没有找到「Cowork」会话标签/)

  // Returning to a started Session completes the open; closing clears it.
  await page.locator(`[data-row-key="session:${fixtures.primarySessionId}"]`).click()
  const ownerTab = coworkTab(page)
  await ownerTab.waitFor({ timeout: 20_000 })
  if (await ownerTab.getAttribute('aria-selected') !== 'true') await ownerTab.click()
  await page.getByTestId('cwi-viewer').waitFor({ timeout: 20_000 })
  await page.getByTestId('cwi-back').click()
  await page.getByTestId('cwi-viewer').waitFor({ state: 'detached', timeout: 10_000 })
  await backToTopicTab(page)
}

/**
 * The work-item list projection and the comment rail's two levels.
 *
 * One injected list row exercises the 已完成 fold, and a second injected row
 * proves the server search narrows an otherwise two-card list. Neither row is
 * persisted, so every other scenario keeps its own seeded counts. Then the
 * viewer proves the rail starts collapsed, opens on the list level, keeps the
 * composer draft across a session round-trip, and owns a clamped, persisted
 * width grip.
 */
async function scenarioWorkItemRailAndList(page, fixtures) {
  // One real list read gives the expected session-title projection.
  const listed = await page.evaluate(async (sessionId) => {
    const response = await fetch(`/api/cowork.artifact.list?sessionId=${encodeURIComponent(sessionId)}`)
    return response.json()
  }, fixtures.primarySessionId)
  const seededItem = listed.items.find(item => item.artifactId === BROWSER_ARTIFACT)
  assert.ok(seededItem, 'the fixture item must be in the list projection')
  const expectedSource = `来源：${seededItem.sessionTitle ?? '未命名会话'}`

  /** Injected rows: 'confirmed' for the fold, 'other' for search, 'off' to drop. */
  let injected = 'confirmed'
  await page.route('**/api/cowork.artifact.list*', async (route) => injectListRows(route, () => injected))
  /** Re-enter the work-items tab so the list reads the patched catalog. */
  const reloadList = async () => {
    await page.locator('[data-testid="cw-tab"][data-tab="topics"]').click()
    await waitForOverview(page)
    await page.locator('[data-testid="cw-tab"][data-tab="work-items"]').click()
    await page.getByTestId('cwi-list').waitFor({ timeout: 15_000 })
  }
  const cardCountIs = (expected) => page.waitForFunction(count =>
    document.querySelectorAll('[data-testid="cwi-card"]').length === count, expected, { timeout: 15_000 })

  try {
    await openWorkItemTab(page)
    const card = await artifactCard(page)

    // Card projection: title, comment count, status, and the session name; the
    // stored path, record id, and owner session id never reach the card.
    assert.match(await card.innerText(), /1 条评论/)
    assert.equal(await card.getByTestId('cwi-card-title').innerText(), '浏览器交付物')
    assert.equal(await card.getByTestId('cwi-card-status').innerText(), '需反馈')
    assert.equal(await card.getByTestId('cwi-card-source').innerText(), expectedSource)
    const cardText = await card.innerText()
    assert.equal(cardText.includes(BROWSER_SPEC_PATH), false, 'the card must not leak the stored path')
    assert.equal(cardText.includes(fixtures.primarySessionId), false, 'the card must not leak the owner session id')
    assert.equal(cardText.includes(BROWSER_ARTIFACT), false, 'the card must not leak the record id')

    // 已完成 is one folded summary row; expanding shows the card and the header
    // collapses it again.
    const confirmedSummary = page.getByTestId('cwi-group-summary')
    await confirmedSummary.waitFor({ timeout: 15_000 })
    assert.match(await confirmedSummary.innerText(), /已完成 1 个工作项/)
    assert.equal(await confirmedSummary.getAttribute('aria-expanded'), 'false')
    const confirmedGroup = page.locator('[data-testid="cwi-group"][data-group="confirmed"]')
    assert.equal(await confirmedGroup.getAttribute('data-collapsed'), 'true')
    assert.equal(await page.getByTestId('cwi-card').count(), 1)
    await confirmedSummary.click()
    await confirmedGroup.filter({ hasText: '已完成的浏览器交付物' }).waitFor({ timeout: 10_000 })
    assert.equal(await confirmedGroup.getAttribute('data-collapsed'), 'false')
    const confirmedCard = page.locator(`[data-testid="cwi-card"][data-artifact-id="${CONFIRMED_ARTIFACT}"]`)
    await confirmedCard.waitFor({ timeout: 10_000 })
    assert.equal(await confirmedCard.getByTestId('cwi-card-status').innerText(), '已完成')
    await confirmedGroup.getByTestId('cwi-group-toggle').click()
    await confirmedSummary.waitFor({ timeout: 10_000 })
    assert.equal(await page.getByTestId('cwi-card').count(), 1)
    assert.equal(await confirmedGroup.getAttribute('data-collapsed'), 'true')

    // Search narrows a two-card list to the one matching title and asks the
    // server with `q`.
    injected = 'other'
    await reloadList()
    await cardCountIs(2)
    const searchToggle = page.getByTestId('cwi-search-toggle')
    assert.equal(await searchToggle.getAttribute('aria-expanded'), 'false')
    await searchToggle.click()
    const searchInput = page.getByTestId('cwi-search-input')
    await searchInput.waitFor({ timeout: 5_000 })
    assert.equal(await searchInput.getAttribute('type'), 'search')
    const searchRequest = page.waitForRequest((request) => {
      try {
        const url = new URL(request.url())
        return url.pathname === '/api/cowork.artifact.list' && url.searchParams.get('q') === '浏览器交'
      } catch {
        return false
      }
    })
    await searchInput.fill('浏览器交')
    assert.equal(new URL((await searchRequest).url()).searchParams.get('q'), '浏览器交')
    await cardCountIs(1)
    assert.equal(await page.getByTestId('cwi-card-title').innerText(), '浏览器交付物')
    // × restores the full list and collapses the field.
    await page.getByTestId('cwi-search-clear').click()
    await searchInput.waitFor({ state: 'detached', timeout: 5_000 })
    await cardCountIs(2)
    // Esc also closes and clears the field.
    await page.getByTestId('cwi-search-toggle').click()
    const escInput = page.getByTestId('cwi-search-input')
    await escInput.waitFor({ timeout: 5_000 })
    await escInput.fill('浏览器交')
    await cardCountIs(1)
    await escInput.press('Escape')
    await escInput.waitFor({ state: 'detached', timeout: 5_000 })
    await cardCountIs(2)
    // Reopening starts from an empty query.
    await page.getByTestId('cwi-search-toggle').click()
    const emptyInput = page.getByTestId('cwi-search-input')
    await emptyInput.waitFor({ timeout: 5_000 })
    assert.equal(await emptyInput.inputValue(), '')
    // No match: the surface names the query and offers 清除搜索.
    await emptyInput.fill('不存在的工作项XYZ')
    const noResult = page.getByTestId('cwi-list-no-result')
    await noResult.waitFor({ timeout: 10_000 })
    assert.match(await noResult.innerText(), /没有匹配「不存在的工作项XYZ」/)
    await page.getByTestId('cwi-search-clear-empty').click()
    await noResult.waitFor({ state: 'detached', timeout: 10_000 })
    await cardCountIs(2)

    // Drop the injected rows before the next scenario reads the catalog.
    injected = 'off'
    await reloadList()
    await cardCountIs(1)
    assert.equal(await page.getByTestId('cwi-group-summary').count(), 0)

    // The rail starts collapsed at the toolbar's 批注 N button and opens on the
    // read-only list level.
    await page.locator(`[data-testid="cwi-card"][data-artifact-id="${BROWSER_ARTIFACT}"]`).click()
    await page.getByTestId('cwi-title').waitFor({ timeout: 15_000 })
    const rail = page.getByTestId('cwi-rail')
    const railToggle = page.getByTestId('cwi-rail-toggle')
    assert.equal(await railToggle.getAttribute('aria-expanded'), 'false')
    assert.match(await railToggle.innerText(), /^批注 1$/)
    assert.equal(await rail.isHidden(), true)
    await railToggle.click()
    await rail.waitFor({ timeout: 10_000 })
    assert.equal(await rail.getAttribute('data-view'), 'list')

    // The list level renders summary cards and filters only: no composer, no
    // reply, no submit control.
    assert.equal(await page.getByTestId('cwi-rail-list').isVisible(), true)
    assert.equal(await page.getByTestId('cwi-thread-filter').count(), 1)
    assert.ok(await page.getByTestId('cwi-thread-summary').count() >= 1)
    assert.equal(await page.getByTestId('cwi-composer').count(), 0)
    assert.equal(await page.getByTestId('cwi-submit').count(), 0)
    assert.equal(await page.getByTestId('cwi-thread-reply').count(), 0)

    // A summary card enters the session level: composer, reply, and a back
    // entry; returning restores the list level.
    const summaryCard = page.locator('[data-testid="cwi-thread"]').first()
    await enterThreadSession(page, summaryCard)
    assert.equal(await page.getByTestId('cwi-composer').isVisible(), true)
    assert.equal(await page.getByTestId('cwi-rail-back').isVisible(), true)
    assert.match(await page.getByTestId('cwi-rail-session-head').innerText(), /第 3 行/)
    await backToRailList(page)
    assert.equal(await page.getByTestId('cwi-composer').count(), 0)

    // The composer draft survives the list/session round-trip.
    await enterThreadSession(page, summaryCard)
    await page.getByTestId('cwi-composer').waitFor({ timeout: 10_000 })
    await page.getByTestId('cwi-composer').fill('草稿保留验证')
    await backToRailList(page)
    await enterThreadSession(page, summaryCard)
    await page.getByTestId('cwi-composer').waitFor({ timeout: 10_000 })
    assert.equal(await page.getByTestId('cwi-composer').inputValue(), '草稿保留验证')
    await page.getByTestId('cwi-composer').fill('')
    await backToRailList(page)

    // 定位 scrolls the viewer to a card's anchor without entering its thread
    // session: the card becomes the selected one and the rail keeps the list.
    const locateCard = page.locator('[data-testid="cwi-thread"]').first()
    await locateCard.getByTestId('cwi-thread-locate').click()
    assert.equal(await page.getByTestId('cwi-rail-list').isVisible(), true)
    assert.equal(await page.locator('[data-testid="cwi-thread"][data-selected="true"]').count(), 1)

    // The width grip: pointer drag, container clamp, persisted value, keyboard
    // step, and the same width after closing and reopening the rail. The
    // default viewport leaves the viewer container too narrow for any width
    // change (the clamp pins it to 280), so this check uses a wide viewport and
    // restores the lane's size afterwards.
    await page.setViewportSize({ width: 1920, height: 1000 })
    const grip = page.getByTestId('cwi-rail-grip')
    await grip.waitFor({ timeout: 10_000 })
    // No width was stored yet in this lane, so the measured container must
    // re-clamp the 336px default before the drag: waiting for the aria value
    // to leave the 280px floor also waits for the ResizeObserver update the
    // drag handler reads.
    assert.equal(await page.evaluate(() => localStorage.getItem('cowork.work-item.railWidth')), null)
    await page.waitForFunction(railWidthSettledInContainer, undefined, { timeout: 10_000 })
    const containerWidth = await rail.evaluate(element => element.parentElement?.clientWidth ?? 0)
    assert.ok(containerWidth > 900, 'the rail container must be wide enough to resize')
    const upper = Math.max(280, Math.min(560, containerWidth - 360))
    assert.ok(upper > 280, 'the wide viewport must leave room above the minimum width')
    const currentWidth = Number(await grip.getAttribute('aria-valuenow'))
    assert.ok(currentWidth >= 280 && currentWidth <= upper, `initial width ${currentWidth} outside [280, ${upper}]`)
    const gripBox = await grip.boundingBox()
    assert.notEqual(gripBox, null)
    await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(gripBox.x + gripBox.width / 2 - 40, gripBox.y + gripBox.height / 2, { steps: 5 })
    await page.mouse.up()
    await page.waitForFunction((target) => {
      const element = document.querySelector('[data-testid="cwi-rail-grip"]')
      return element !== null && Math.abs(Number(element.getAttribute('aria-valuenow')) - target) <= 2
    }, currentWidth + 40, { timeout: 5_000 })
    const draggedWidth = Number(await grip.getAttribute('aria-valuenow'))
    assert.ok(draggedWidth <= upper, 'the drag must respect the container clamp')
    assert.equal(Number(await page.evaluate(() => localStorage.getItem('cowork.work-item.railWidth'))), draggedWidth)
    const railBox = await rail.boundingBox()
    assert.notEqual(railBox, null)
    assert.ok(Math.abs(railBox.width - draggedWidth) <= 1.5, 'the rail renders the dragged width')
    await railToggle.click()
    await rail.waitFor({ state: 'hidden', timeout: 5_000 })
    await railToggle.click()
    await rail.waitFor({ timeout: 10_000 })
    assert.equal(Number(await grip.getAttribute('aria-valuenow')), draggedWidth)
    await grip.focus()
    await page.keyboard.press('ArrowLeft')
    const expectedWidth = Math.round(Math.min(Math.max(draggedWidth + 8, 280), upper))
    await page.waitForFunction((target) => {
      const element = document.querySelector('[data-testid="cwi-rail-grip"]')
      return element !== null && Number(element.getAttribute('aria-valuenow')) === target
    }, expectedWidth, { timeout: 5_000 })

    await page.getByTestId('cwi-back').click()
    await page.getByTestId('cwi-viewer').waitFor({ state: 'detached', timeout: 10_000 })
  } finally {
    await page.setViewportSize({ width: 1440, height: 1000 }).catch(() => {})
    await page.unroute('**/api/cowork.artifact.list*').catch(() => {})
  }
  await backToTopicTab(page)
}

/**
 * A work item opened from another Session stays a read-only preview, and
 * "open in the owning session" is the only way to switch.
 *
 * The second Session lives in the same project, so the rail lists the same
 * work item while its owner is the first Session.
 */
async function scenarioWorkItemCrossSession(page, fixtures) {
  const otherSessionId = await createSessionIn(page, fixtures.primaryWorkspaceId, 'primary-repo')
  assert.notEqual(otherSessionId, fixtures.primarySessionId)
  await engageSession(page, '跨会话第二会话')

  await ensurePanel(page)
  await page.locator('[data-testid="cw-tab"][data-tab="work-items"]').click()
  await openArtifactViewer(page)

  // T5: no editor, confirm, reply, resolve, or comment submission is offered.
  const banner = page.getByTestId('cwi-cross-banner')
  await banner.waitFor({ timeout: 10_000 })
  assert.match(await banner.innerText(), /当前会话不是该工作项所属会话/)
  assert.match(await banner.innerText(), /在所属会话打开/)
  assert.equal(await page.getByTestId('cwi-edit').isDisabled(), true)
  // A read-only preview can read the numbered source but never opens an editor.
  const mode = page.getByTestId('cwi-mode')
  assert.equal(await mode.getAttribute('data-mode'), 'read')
  await mode.click()
  assert.equal(await mode.getAttribute('data-mode'), 'source')
  await page.getByTestId('cwi-lines').waitFor({ timeout: 10_000 })
  assert.equal(await page.getByTestId('cwi-editor').count(), 0)
  await mode.click()
  await page.getByTestId('cwi-md-read').waitFor({ timeout: 10_000 })
  assert.equal(await page.getByTestId('cwi-confirm').isDisabled(), true)
  await openRail(page)
  // The rail opens at the read-only list level; the reply/toggle controls and
  // the composer live in the thread's session level.
  assert.equal(await page.getByTestId('cwi-composer').count(), 0, 'the list level is read-only')
  await enterThreadSession(page)
  assert.equal(await page.getByTestId('cwi-thread-reply').first().isDisabled(), true)
  assert.equal(await page.getByTestId('cwi-thread-toggle').first().isDisabled(), true)
  assert.equal(await page.getByTestId('cwi-composer').isDisabled(), true)
  assert.equal(await page.getByTestId('cwi-submit').isDisabled(), true)
  await selectReadingText(page, '第二段')
  assert.equal(await page.getByTestId('cwi-annotate').isDisabled(), true)
  await page.keyboard.press('Escape')
  await page.getByTestId('cwi-md-selection').waitFor({ state: 'detached', timeout: 5_000 })

  // T8: the cross-session preview reads the same artifact through its owner
  // session, and "open in the owning session" switches without a reload.
  await page.getByTestId('cwi-cross-open').click()
  await page.locator(`[data-conversation-session="${fixtures.primarySessionId}"]`).waitFor({ timeout: 20_000 })
  await banner.waitFor({ state: 'detached', timeout: 20_000 })
  assert.equal(await page.getByTestId('cwi-edit').isEnabled(), true)
  assert.equal(await page.getByTestId('cwi-cross-error').count(), 0)

  await page.getByTestId('cwi-back').click()
  await page.getByTestId('cwi-viewer').waitFor({ state: 'detached', timeout: 10_000 })
  await backToTopicTab(page)
}

/**
 * A work item whose owner session is gone still opens as a read-only preview,
 * and "open in the owning session" fails visibly instead of pretending.
 *
 * The list and the owner-scoped reads are proxied to the real fixture so the
 * viewer has content; only the owner identity is impossible to navigate to.
 */
async function scenarioWorkItemOwnerFailure(page, fixtures) {
  const ghost = 'artifact-browser-ownerless'
  await ensurePanel(page)
  await page.locator('[data-testid="cw-tab"][data-tab="work-items"]').click()
  await page.locator(`[data-testid="cwi-card"][data-artifact-id="${BROWSER_ARTIFACT}"]`).waitFor({ timeout: 15_000 })

  // Append one listed item whose owner the host does not know.
  await page.route('**/api/cowork.artifact.list*', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    body.items = [...body.items, {
      ...body.items[0],
      artifactId: ghost,
      title: '所属会话已不可用',
      ownerSessionId: GHOST_OWNER,
    }]
    // A list request can be superseded by a newer read; only the latest one is
    // the catalog this scenario intends to see.
    await route.fulfill({ response, json: body }).catch(() => {})
  })
  /**
   * Continue a request that is not for the ghost artifact.
   *
   * @returns true when the route was continued by this helper.
   */
  const continueUnlessGhost = async (route) => {
    if (new URL(route.request().url()).searchParams.get('artifactId') !== ghost) {
      await route.continue().catch(() => {})
      return true
    }
    return false
  }
  /** Re-label a proxied fixture response as the ghost work item. */
  const ghostBody = (body) => {
    if (body === null) return null
    if (body.record !== undefined) body.record = { ...body.record, artifactId: ghost, title: '所属会话已不可用' }
    if (body.artifactId !== undefined) body.artifactId = ghost
    return body
  }
  /** Mark the ghost item's primary file missing and attach one failed delivery. */
  const patchGhostDetail = (body) => {
    body.record = {
      ...body.record,
      files: body.record.files.map(file => ({ ...file, missing: true })),
    }
    body.dispatches = [{
      dispatchId: 'dispatch-browser-readonly',
      state: 'failed',
      commentIds: ['comment-browser-1'],
      errorCode: 'artifact/dispatch-unavailable',
      updatedAt: '2099-01-01T00:00:00.000Z',
    }]
  }
  /** Proxy one owner-scoped read onto the real fixture Session/artifact. */
  const proxy = async (route) => {
    if (await continueUnlessGhost(route)) return
    const url = new URL(route.request().url())
    url.searchParams.set('sessionId', fixtures.primarySessionId)
    url.searchParams.set('artifactId', BROWSER_ARTIFACT)
    const response = await route.fetch({ url: url.toString() })
    const body = ghostBody(await response.json().catch(() => null))
    if (body === null) {
      await route.fulfill({ response }).catch(() => {})
      return
    }
    if (url.pathname.endsWith('.detail')) patchGhostDetail(body)
    await route.fulfill({ response, json: body }).catch(() => {})
  }
  /** The ghost item's primary file is gone; the rebind entry must stay read-only. */
  const missingFile = async (route) => {
    if (await continueUnlessGhost(route)) return
    await route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: { code: 'artifact/file-missing', message: '文件已移动' } }),
    }).catch(() => {})
  }
  await page.route('**/api/cowork.artifact.detail*', proxy)
  await page.route('**/api/cowork.artifact.file*', missingFile)
  await page.route('**/api/cowork.artifact.comments*', proxy)
  try {
    // Re-enter the tab so the list reads the patched catalog.
    await page.locator('[data-testid="cw-tab"][data-tab="topics"]').click()
    await waitForOverview(page)
    await page.locator('[data-testid="cw-tab"][data-tab="work-items"]').click()
    const ghostCard = page.locator(`[data-testid="cwi-card"][data-artifact-id="${ghost}"]`)
    await ghostCard.waitFor({ timeout: 15_000 })
    await ghostCard.click()
    await page.getByTestId('cwi-title').waitFor({ timeout: 15_000 })
    await page.getByTestId('cwi-cross-banner').waitFor({ timeout: 10_000 })
    // A missing primary file renders the rebind entry instead of an edit button.
    assert.equal(await page.getByTestId('cwi-edit').count(), 0)
    assert.equal(await page.getByTestId('cwi-confirm').isDisabled(), true)
    await openRail(page)
    // Every write path stays disabled: rebinding the file and retrying a
    // delivery both mutate the owning session's work item.
    assert.equal(await page.getByTestId('cwi-rebind-input').isDisabled(), true)
    assert.equal(await page.getByTestId('cwi-rebind-submit').isDisabled(), true)
    assert.equal(await page.getByTestId('cwi-dispatch-retry').first().isDisabled(), true)

    // The host refuses the unknown session; the failure is visible and the
    // viewer stays a read-only preview.
    await page.getByTestId('cwi-cross-open').click()
    const failure = page.getByTestId('cwi-cross-error')
    await failure.waitFor({ timeout: 10_000 })
    assert.match(await failure.innerText(), /切换会话失败|切换后没有进入所属会话/)
    await page.getByTestId('cwi-cross-retry').click()
    await failure.waitFor({ timeout: 10_000 })
    assert.equal(await page.getByTestId('cwi-rebind-submit').isDisabled(), true)
    assert.equal(await page.getByTestId('cwi-cross-banner').count(), 1)

    await page.getByTestId('cwi-back').click()
    await page.getByTestId('cwi-viewer').waitFor({ state: 'detached', timeout: 10_000 })
  } finally {
    await page.unroute('**/api/cowork.artifact.list*')
    await page.unroute('**/api/cowork.artifact.detail*')
    await page.unroute('**/api/cowork.artifact.file*')
    await page.unroute('**/api/cowork.artifact.comments*')
  }
  await backToTopicTab(page)
}

/** Run the entry journeys in their seeded order. */
export async function runWorkItemSession(page, fixtures) {
  await check('a work item opens in the Cowork view tab and returns to Chat without losing the document', () => scenarioWorkItemViewTab(page))
  await check('a blank session reports the missing Cowork tab and retries visibly', () => scenarioWorkItemTabFailure(page, fixtures))
  await check('the work-item rail projects counts, filters, search, thread levels, width grip, and drafts', () => scenarioWorkItemRailAndList(page, fixtures))
  await check('a cross-session work item stays read-only until it is opened in its owning session', () => scenarioWorkItemCrossSession(page, fixtures))
  await check('an unknown owner session keeps the work item read-only and reports the switch failure', () => scenarioWorkItemOwnerFailure(page, fixtures))
}
