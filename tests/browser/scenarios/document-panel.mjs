/**
 * superAgent-on host: the 工作项 tab lists the seeded documents, opens the
 * markdown viewer (read/source modes, thread toggle, outline, back), shows the
 * diagram placeholder, recovers from failed reads, opens W1 through the plan
 * page's openDocument seam, and moves a confirmed document into 已完成.
 */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import {
  normalizedText,
  openDocumentViewer,
  openDocumentsList,
  openFromPlanList,
  startDocumentSession,
  testText,
} from './document-shared.mjs'

function exactCount(value, expected, label) {
  assert.equal(value, expected, label)
}

async function scenarioList(page, fixtures) {
  await startDocumentSession(page, fixtures)
  await openDocumentsList(page)
  assert.match(await testText(page, 'document-filter-all'), /全部\s*5/)
  assert.match(await testText(page, 'document-filter-confirm'), /待确认\s*2/)
  assert.match(await testText(page, 'document-filter-feedback'), /需反馈\s*0/)
  assert.match(await testText(page, 'document-filter-active'), /进行中\s*3/)

  const rowW1 = page.getByTestId('document-row-W1')
  await rowW1.waitFor()
  assert.equal(await rowW1.getAttribute('data-stage'), 'confirm')
  assert.equal(await testText(page, 'document-row-sub-W1'), '列表视图 · T4 · 批注 1')
  assert.equal(await testText(page, 'document-row-sub-W2'), '运行中的任务 · T6')
  assert.equal(await testText(page, 'document-row-sub-W3'), '手动打开')
  await page.getByTestId('document-group-confirm').getByTestId('document-row-W2').waitFor()
  await page.getByTestId('document-group-active').getByTestId('document-row-W3').waitFor()

  await page.getByTestId('document-filter-active').click()
  assert.equal(await page.getByTestId('document-filter-active').getAttribute('aria-pressed'), 'true')
  exactCount(await page.getByTestId('document-group-confirm').count(), 0, '筛选进行中时待确认分组隐藏')
  await page.getByTestId('document-row-W3').waitFor()
  exactCount(await page.getByTestId('document-row-W1').count(), 0, '筛选进行中时 W1 不显示')
  await page.getByTestId('document-filter-all').click()

  await page.getByTestId('document-search-toggle').click()
  await page.getByTestId('document-search').fill('收件箱')
  await page.getByTestId('document-row-W3').waitFor()
  exactCount(await page.getByTestId('document-row-W1').count(), 0, '搜索收件箱不匹配 W1')
  await page.getByTestId('document-search').fill('不存在的标题')
  await page.getByTestId('document-none').waitFor()
  await page.getByTestId('document-search-toggle').click()
  await page.getByTestId('document-row-W1').waitFor()
}

async function scenarioViewer(page) {
  await openDocumentViewer(page, 'W1')
  const layout = await page.getByTestId('annotated-document').getAttribute('data-layout')
  assert.ok(layout === 'gutter' || layout === 'rail', `unexpected annotation layout ${String(layout)}`)
  assert.equal(await testText(page, 'document-crumb'), 'docs/p2-board.md · 工作项 · 列表视图 T4')
  assert.equal(await page.getByTestId('document-path').innerText(), 'docs/p2-board.md')
  assert.equal(await testText(page, 'document-revision'), 'r1')
  assert.equal(await testText(page, 'document-thread-count'), '批注 1')
  assert.equal(await page.getByTestId('document-tab').getAttribute('data-suggestions'), '3')
  assert.equal(await page.getByTestId('document-tab').getAttribute('data-mode'), 'read')
  assert.equal(await page.getByTestId('document-mode-read').getAttribute('aria-selected'), 'true')

  const body = page.getByTestId('document-body')
  await body.locator('[data-source-line-start]').first().waitFor()
  assert.match(await body.innerText(), /列表视图把 Feature 分组/)
  assert.match(await body.innerText(), /const projection = await store\.snapshot\(\)/)
  await page.locator('h1[data-source-line-start="1"][data-source-line-end="1"]').waitFor()

  // 批注开关：隐藏批注栏后再打开。
  await page.getByTestId('document-thread-count').click()
  assert.equal(await page.getByTestId('document-tab').getAttribute('data-threads'), 'hidden')
  assert.equal(await page.getByTestId('annotation-gutter').isVisible().catch(() => false), false)
  assert.equal(await page.getByTestId('annotation-rail').isVisible().catch(() => false), false)
  await page.getByTestId('document-thread-count').click()
  assert.equal(await page.getByTestId('document-tab').getAttribute('data-threads'), 'shown')
  const sidebarTestId = layout === 'rail' ? 'annotation-rail' : 'annotation-gutter'
  await page.getByTestId(sidebarTestId).waitFor()

  // 目录：从标签头打开。
  const outlineToggle = page.getByTestId('outline-toggle')
  await outlineToggle.waitFor()
  if (await outlineToggle.getAttribute('aria-expanded') !== 'true') await outlineToggle.click()
  await page.getByTestId('document-outline').waitFor()
  assert.match(await normalizedText(page.getByTestId('document-outline')), /目标/)
  await page.getByTestId('document-outline').getByRole('button', { name: '目标' }).click()
  await outlineToggle.click()

  await page.getByTestId('document-mode-source').click()
  assert.equal(await page.getByTestId('document-tab').getAttribute('data-mode'), 'source')
  assert.equal(await page.getByTestId('document-mode-source').getAttribute('aria-selected'), 'true')
  assert.match(await normalizedText(page.getByTestId('document-source').locator('li').first()), /# 列表视图设计方案/)
  await page.getByTestId('document-mode-read').click()
  await page.getByTestId('annotated-document').waitFor()

  await page.getByTestId('document-back').click()
  await page.getByTestId('document-list').waitFor()
}

async function scenarioArtifactLink(page) {
  await openDocumentViewer(page, 'W1')
  const link = page.locator('a.cwl-md-artifact-link')
  assert.equal(await link.count(), 1)
  assert.equal(await link.getAttribute('href'), 'docs/p6-runtime-flow.mmd')
  const before = page.url()
  await link.click()
  // The link opens the target work item inside the viewer; the page itself must not navigate.
  await page.getByTestId('document-unsupported').waitFor({ timeout: 15_000 })
  assert.equal(page.url(), before)
  assert.equal(await page.getByTestId('document-tab').getAttribute('data-mode'), 'diagram')
  assert.equal(await page.getByTestId('document-path').innerText(), 'docs/p6-runtime-flow.mmd')
  await page.getByTestId('document-back').click()
  await page.getByTestId('document-list').waitFor({ timeout: 15_000 })
}

async function scenarioDiagram(page) {
  await openDocumentViewer(page, 'W2')
  assert.equal(await page.getByTestId('document-tab').getAttribute('data-mode'), 'diagram')
  await page.getByTestId('document-unsupported').waitFor()
  assert.match(await testText(page, 'document-unsupported'), /此类型文档将在后续阶段提供查看与编辑。/)
  assert.equal(await page.getByTestId('document-path').innerText(), 'docs/p6-runtime-flow.mmd')
  await page.getByTestId('document-back').click()
  await page.getByTestId('document-list').waitFor()
}

const RETRY_BUTTON_SELECTOR = '[data-testid="document-retry"], [data-testid="document-list-retry"]'

/** Record the real user click on a retry button so background reloads cannot release a failed read. */
async function recordRetryClicks(page) {
  await page.evaluate((selector) => {
    const controller = new AbortController()
    document.addEventListener('click', (event) => {
      const target = event.target
      if (!(target instanceof Element)) return
      const retry = target.closest(selector)
      if (retry === null) return
      document.documentElement.dataset.coworkRetryClicked = retry.getAttribute('data-testid') ?? ''
    }, { capture: true, signal: controller.signal })
    globalThis.__coworkRetryClickAbort = controller
  }, RETRY_BUTTON_SELECTOR)
}

async function stopRecordingRetryClicks(page) {
  await page.evaluate(() => {
    globalThis.__coworkRetryClickAbort?.abort()
    delete globalThis.__coworkRetryClickAbort
    delete document.documentElement.dataset.coworkRetryClicked
  })
}

async function retryClicked(page, testId) {
  return page.evaluate((id) => (
    document.documentElement.dataset.coworkRetryClicked === id
  ), testId)
}

async function scenarioErrors(page) {
  // 先进入一次查看器再返回，等返回触发的列表重读结束，
  // 这样后面的 W1 失败路由只会命中查看器的读取。
  await openDocumentViewer(page, 'W1')
  await page.getByTestId('annotated-document').waitFor({ timeout: 15_000 })
  const isStudio = (response) => {
    try {
      return new URL(response.url()).pathname === '/api/cowork/studio'
        && response.request().method() === 'GET'
    } catch {
      return false
    }
  }
  const isView = (documentId) => (response) => {
    try {
      return new URL(response.url()).pathname === `/api/cowork/documents/${documentId}`
        && response.request().method() === 'GET'
    } catch {
      return false
    }
  }
  const reloaded = [
    page.waitForResponse(isStudio, { timeout: 15_000 }),
    ...['W1', 'W2', 'W3', 'doc-decision-browser', 'doc-old-browser']
      .map((id) => page.waitForResponse(isView(id), { timeout: 15_000 })),
  ]
  await page.getByTestId('document-back').click()
  await Promise.all(reloaded)
  await page.getByTestId('document-list').waitFor({ timeout: 15_000 })

  await recordRetryClicks(page)
  try {
    // 查看器加载失败：错误条中文，重试后加载成功。
    // The panel's list hook stays mounted behind the viewer and also reads W1;
    // fail only the read that arrives while the viewer surface is mounted so a
    // background list reload cannot turn the list into an error page under the click.
    await page.route('**/api/cowork/documents/W1*', async (route) => {
      const viewerMounted = await page.evaluate(() => (
        document.querySelector('[data-testid="document-viewer-state"], [data-testid="document-tab"]') !== null
      ))
      if (!viewerMounted) return route.continue()
      if (await retryClicked(page, 'document-retry')) return route.continue()
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'internal', message: '文档接口暂不可用' } }),
      })
    })
    await page.getByTestId('document-row-W1').click()
    const viewerError = page.getByTestId('document-viewer-error')
    await viewerError.waitFor({ timeout: 15_000 })
    assert.match(await testText(page, 'document-viewer-error'), /服务器内部错误/)
    await page.getByTestId('document-retry').click()
    await page.getByTestId('document-tab').waitFor({ timeout: 15_000 })

    // 返回列表时 studio 读取失败：列表错误条与重试。
    await page.route('**/api/cowork/studio*', async (route) => {
      if (await retryClicked(page, 'document-list-retry')) return route.continue()
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'internal', message: '工作项接口暂不可用' } }),
      })
    })
    await page.getByTestId('document-back').click()
    const listError = page.getByTestId('document-list-error')
    await listError.waitFor({ timeout: 15_000 })
    assert.match(await testText(page, 'document-list-error'), /服务器内部错误/)
    await page.getByTestId('document-list-retry').click()
    await page.getByTestId('document-list').waitFor({ timeout: 15_000 })
    await page.getByTestId('document-row-W1').waitFor()
  } finally {
    await page.unroute('**/api/cowork/documents/W1*')
    await page.unroute('**/api/cowork/studio*')
    await stopRecordingRetryClicks(page)
  }
}

async function scenarioOpenFromPlan(page) {
  await openFromPlanList(page)
  assert.equal(await page.getByTestId('panel-tab-documents').getAttribute('aria-selected'), 'true')
  assert.equal(await page.getByTestId('document-path').innerText(), 'docs/p2-board.md')
  assert.match(await testText(page, 'document-crumb'), /列表视图 T4/)
  await page.getByTestId('panel-tab-plan').click()
  await page.getByTestId('plan-list').waitFor({ timeout: 15_000 })
}

async function scenarioConfirm(page) {
  await openDocumentViewer(page, 'W3')
  assert.equal(await testText(page, 'document-confirm'), '确认')
  let failConfirm = true
  await page.route('**/api/cowork/documents/W3/confirm', async (route) => {
    if (!failConfirm) return route.continue()
    failConfirm = false
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'internal', message: '确认接口暂不可用' } }),
    })
  })
  await page.getByTestId('document-confirm').click()
  await page.getByTestId('document-error').waitFor({ timeout: 10_000 })
  assert.match(await testText(page, 'document-error'), /服务器内部错误/)
  assert.equal(await page.getByTestId('document-confirm').isDisabled(), false)
  await page.unroute('**/api/cowork/documents/W3/confirm')
  await page.getByTestId('document-confirm').click()
  await page.waitForFunction(() => (
    document.querySelector('[data-testid="document-confirm"]')?.textContent?.trim() === '已确认'
  ), null, { timeout: 15_000 })
  assert.equal(await page.getByTestId('document-confirm').isDisabled(), true)
  assert.equal(await testText(page, 'document-revision'), 'r1')
  await page.getByTestId('document-back').click()
  await page.getByTestId('document-list').waitFor({ timeout: 15_000 })
  const done = page.getByTestId('document-done-toggle')
  await done.waitFor({ timeout: 15_000 })
  assert.match(await normalizedText(done), /已完成 1 个工作项 · 收件箱验收记录/)
  assert.equal(await page.getByTestId('document-row-W3').count(), 0)
  await done.click()
  await page.getByTestId('document-row-W3').waitFor()
  assert.equal(await page.getByTestId('document-row-W3').getAttribute('data-stage'), 'done')
}

async function scenarioEmptyList(page) {
  await page.route('**/api/cowork/studio*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ entries: [] }),
  }))
  await openFromPlanList(page)
  await page.getByTestId('document-back').click()
  const empty = page.getByTestId('panel-body-documents').getByTestId('panel-empty')
  await empty.waitFor({ timeout: 15_000 })
  assert.match(await normalizedText(empty), /还没有工作项/)
  await page.unroute('**/api/cowork/studio*')

  // Recover the real list through the plan entry so later journeys see the rows.
  await openFromPlanList(page, { clickListTab: false })
  await page.getByTestId('document-back').click()
  await page.getByTestId('document-list').waitFor({ timeout: 15_000 })
  await page.getByTestId('document-row-W1').waitFor()
}

export async function runDocumentPanel(page, fixtures) {
  await check('the work-items tab groups the seeded documents by stage with counts and subtitles', () => scenarioList(page, fixtures))
  await check('the markdown viewer reads, switches modes, toggles threads and returns to the list', () => scenarioViewer(page))
  await check('clicking an artifact link opens the target work item without leaving the viewer', () => scenarioArtifactLink(page))
  await check('a diagram work item shows the unsupported placeholder and returns to the list', () => scenarioDiagram(page))
  await check('failed document and studio reads show the Chinese error and retry into the loaded surface', () => scenarioErrors(page))
  await check('the plan list open-document entry switches to the work-items tab and opens W1', () => scenarioOpenFromPlan(page))
  await check('confirming a document disables the button and moves the row into the done group', () => scenarioConfirm(page))
  await check('an empty studio renders the work-items empty state', () => scenarioEmptyList(page))
}
