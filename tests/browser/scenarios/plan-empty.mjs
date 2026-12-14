/** superAgent-on host: a project without plan events renders the plan page empty state. */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import { createSessionIn, engageSession } from './shared.mjs'
import { ensurePlanPanel } from './plan-shared.mjs'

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

async function scenarioEmptyPlan(page, fixtures) {
  await page.route('**/api/cowork/snapshot*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(EMPTY_SNAPSHOT),
  }))
  await page.route('**/api/cowork/runtime*', (route) => route.fulfill({
    status: 500,
    contentType: 'application/json',
    body: JSON.stringify({ error: { code: 'internal', message: 'runtime fixture boom' } }),
  }))
  await createSessionIn(page, fixtures.primaryWorkspaceId, 'plan-repo')
  await engageSession(page, '计划空状态开始会话')
  await ensurePlanPanel(page)
  await page.getByTestId('plan-empty').waitFor({ timeout: 15_000 })
  assert.equal(await page.getByTestId('plan-views').count(), 0)
  assert.match(await page.getByTestId('plan-empty').innerText(), /还没有计划/)
}

export async function runPlanEmpty(page, fixtures) {
  await check('a session whose snapshot has no plan renders the plan empty state', () => scenarioEmptyPlan(page, fixtures))
}
