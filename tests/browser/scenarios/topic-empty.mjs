/** superAgent-on host: empty topics, memory and activity routes render their empty states. */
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

async function scenarioEmptyStates(page, fixtures) {
  for (const [pattern, body] of EMPTY_ROUTES) {
    await page.route(pattern, (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    }))
  }
  await createSessionIn(page, fixtures.primaryWorkspaceId, 'plan-repo')
  await engageSession(page, '主题空状态开始会话')
  await ensurePlanPanel(page)

  await openPanelTab(page, 'topics')
  const topicsEmpty = page.getByTestId('panel-body-topics').getByTestId('panel-empty')
  await topicsEmpty.waitFor({ timeout: 15_000 })
  assert.equal(await topicsEmpty.innerText(), '还没有主题。')

  await openPanelTab(page, 'memory')
  const memoryEmpty = page.getByTestId('panel-body-memory').getByTestId('panel-empty')
  await memoryEmpty.waitFor({ timeout: 15_000 })
  assert.equal(await memoryEmpty.innerText(), '项目记忆为空。')

  await openPanelTab(page, 'activity')
  const activityEmpty = page.getByTestId('panel-body-activity').getByTestId('panel-empty')
  await activityEmpty.waitFor({ timeout: 15_000 })
  assert.equal(await activityEmpty.innerText(), '还没有活动。')

  for (const [pattern] of EMPTY_ROUTES) await page.unroute(pattern)
  await page.getByTestId('panel-tab-plan').click()
  await page.getByTestId('plan-panel').waitFor({ timeout: 15_000 })
}

export async function runTopicEmpty(page, fixtures) {
  await check('empty topics, memory and activity routes render their empty states', () => scenarioEmptyStates(page, fixtures))
}
