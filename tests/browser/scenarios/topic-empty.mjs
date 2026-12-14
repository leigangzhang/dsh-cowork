/**
 * superAgent-on host: empty topics, memory and activity routes render their
 * empty states.
 *
 * Runs last in the plan host: it creates a fresh session and mocks the snapshot
 * and tab routes, so a later plan scenario would read these empty responses.
 */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import { createSessionIn, engageSession } from './shared.mjs'
import { ensurePlanPanel } from './plan-shared.mjs'
import { openPanelTab } from './topic-shared.mjs'

const EMPTY_SNAPSHOT = {
  protocolVersion: '2.0.0',
  projectId: 'plan-empty-fixture',
  seq: 0,
  plans: [],
  features: [],
  tasks: [],
  assignments: [],
  inbox: [],
  runParams: { maxActiveTopics: 3 },
  patchProposals: [],
  suspensions: [],
  projectRunParams: {},
}

const EMPTY_ROUTES = [
  ['**/api/cowork/snapshot*', EMPTY_SNAPSHOT],
  ['**/api/cowork/runtime*', { at: '2026-12-05T09:16:00.000Z', seq: 0, topics: [], health: { inFlight: 0, normal: 0, suspect: 0, awaitingApproval: 0, oldestApprovalSince: null }, maxContext: null, rotations: 0 }],
  ['**/api/cowork/notifications*', { entries: [], unread: 0, readUpToSeq: 0 }],
  ['**/api/cowork/memory*', { rules: [], runParamRules: [], conventions: [], ownership: [], planSummaries: [] }],
  ['**/api/cowork/studio*', { entries: [] }],
  ['**/api/cowork/activity*', { entries: [] }],
]

async function installOkRoutes(page, routes) {
  for (const [pattern, body] of routes) {
    await page.route(pattern, (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    }))
  }
}

const ERROR_ROUTES = Object.freeze({
  runtime: '**/api/cowork/runtime*',
  notifications: '**/api/cowork/notifications*',
  memory: '**/api/cowork/memory*',
  studio: '**/api/cowork/studio*',
  activity: '**/api/cowork/activity*',
})

async function installErrorRoute(page, pattern) {
  await page.route(pattern, (route) => route.fulfill({
    status: 500,
    contentType: 'application/json',
    body: JSON.stringify({ error: { code: 'internal', message: 'fixture boom' } }),
  }))
}

async function assertEmptySurface(page, tab, text) {
  const empty = page.getByTestId(`panel-body-${tab}`).getByTestId('panel-empty')
  await empty.waitFor({ timeout: 15_000 })
  assert.equal(await empty.innerText(), text)
}

/** Replace one failing route with its empty 200 body so the retry lands on the empty state. */
async function swapToEmpty(page, key) {
  const pattern = ERROR_ROUTES[key]
  await page.unroute(pattern)
  const empty = EMPTY_ROUTES.find(([entry]) => entry === pattern)
  if (empty === undefined) throw new Error(`no empty body for ${key}`)
  await installOkRoutes(page, [empty])
}

async function scenarioEmptyStates(page, fixtures) {
  await installOkRoutes(page, EMPTY_ROUTES)
  await createSessionIn(page, fixtures.primaryWorkspaceId, 'plan-repo')
  await engageSession(page, '主题空状态开始会话')
  await ensurePlanPanel(page)

  await openPanelTab(page, 'topics')
  await assertEmptySurface(page, 'topics', '还没有主题。')
  await openPanelTab(page, 'memory')
  await assertEmptySurface(page, 'memory', '项目记忆为空。')
  await openPanelTab(page, 'activity')
  await assertEmptySurface(page, 'activity', '还没有活动。')

  for (const [pattern] of EMPTY_ROUTES) await page.unroute(pattern)
  await page.getByTestId('panel-tab-plan').click()
  await page.getByTestId('plan-panel').waitFor({ timeout: 15_000 })
}

async function scenarioPanelErrors(page, fixtures) {
  await page.route(EMPTY_ROUTES[0][0], (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(EMPTY_SNAPSHOT),
  }))
  for (const pattern of Object.values(ERROR_ROUTES)) await installErrorRoute(page, pattern)
  await createSessionIn(page, fixtures.primaryWorkspaceId, 'plan-repo')
  await engageSession(page, '主题错误状态开始会话')
  await ensurePlanPanel(page)

  await openPanelTab(page, 'activity')
  const activityError = page.getByTestId('activity-error')
  await activityError.waitFor({ timeout: 15_000 })
  assert.match(await activityError.innerText(), /活动加载失败：服务器内部错误/)
  await swapToEmpty(page, 'activity')
  await page.getByTestId('activity-retry').click()
  await assertEmptySurface(page, 'activity', '还没有活动。')

  await openPanelTab(page, 'memory')
  const memoryError = page.getByTestId('memory-error')
  await memoryError.waitFor({ timeout: 15_000 })
  assert.match(await memoryError.innerText(), /项目记忆加载失败：服务器内部错误/)
  await swapToEmpty(page, 'memory')
  await swapToEmpty(page, 'studio')
  await page.getByTestId('memory-retry').click()
  await assertEmptySurface(page, 'memory', '项目记忆为空。')

  await openPanelTab(page, 'topics')
  const topicsError = page.getByTestId('topics-error')
  await topicsError.waitFor({ timeout: 15_000 })
  assert.match(await topicsError.innerText(), /主题加载失败：服务器内部错误/)
  await swapToEmpty(page, 'runtime')
  await swapToEmpty(page, 'notifications')
  await page.getByTestId('topics-retry').click()
  await assertEmptySurface(page, 'topics', '还没有主题。')

  for (const pattern of Object.values(ERROR_ROUTES)) await page.unroute(pattern)
  await page.unroute(EMPTY_ROUTES[0][0])
  await page.getByTestId('panel-tab-plan').click()
  await page.getByTestId('plan-panel').waitFor({ timeout: 15_000 })
}

export async function runTopicEmpty(page, fixtures) {
  await check('empty topics, memory and activity routes render their empty states', () => scenarioEmptyStates(page, fixtures))
  await check('failed tab loads show the Chinese error copy and retry into the empty states', () => scenarioPanelErrors(page, fixtures))
}
