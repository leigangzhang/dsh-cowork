/** superAgent-on host: project-memory rule writes and plan run-param overrides through the real routes. */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import { ensurePlanPanel } from './plan-shared.mjs'
import { openMemoryPage } from './topic-shared.mjs'

/** Return to the primary seeded session after the empty-state scenarios' fresh session. */
async function switchToPrimary(page, fixtures) {
  const row = page.locator(`[data-row-key="session:${fixtures.primarySessionId}"]`)
  await row.waitFor({ timeout: 20_000 })
  await row.click()
  await ensurePlanPanel(page)
  await page.getByTestId('panel-tab-plan').click()
  await page.getByTestId('plan-views').waitFor({ timeout: 15_000 })
}

/** Fulfil, fail or pass through the memory-policy write for one failing submit. */
function policyWriteRoute(mode) {
  return async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    if (mode.value === 'refused') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false }) })
      return
    }
    if (mode.value === 'error') {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'internal', message: 'policies fixture boom' } }),
      })
      return
    }
    await route.continue()
  }
}

async function scenarioMemoryAddRule(page, fixtures) {
  await switchToPrimary(page, fixtures)
  await openMemoryPage(page)
  await page.getByTestId('project-memory-add').click()
  await page.getByTestId('project-memory-add-dialog').waitFor({ timeout: 10_000 })
  await page.keyboard.press('Escape')
  await page.getByTestId('project-memory-add-dialog').waitFor({ state: 'detached', timeout: 5_000 })
  await page.getByTestId('project-memory-add').click()
  await page.getByTestId('project-memory-add-dialog').waitFor({ timeout: 10_000 })
  await page.getByTestId('project-memory-add-submit').click()
  const dialogError = page.locator('.cwl-mem-dialog-error')
  await dialogError.waitFor({ timeout: 5_000 })
  assert.equal(await dialogError.innerText(), '规则不能为空。')

  await page.getByTestId('project-memory-add-input').fill('浏览器新增规则')
  const mode = { value: 'refused' }
  await page.route('**/api/cowork/memory/policies', policyWriteRoute(mode))
  await page.getByTestId('project-memory-add-submit').click()
  await page.waitForFunction(
    () => document.querySelector('.cwl-mem-dialog-error')?.textContent === '没有可写入的未结束计划。',
    null,
    { timeout: 5_000 },
  )
  mode.value = 'error'
  await page.getByTestId('project-memory-add-submit').click()
  await page.waitForFunction(
    () => document.querySelector('.cwl-mem-dialog-error')?.textContent?.includes('服务器内部错误') === true,
    null,
    { timeout: 5_000 },
  )
  mode.value = 'ok'
  await page.getByTestId('project-memory-add-input').press('Control+Enter')
  await page.getByTestId('project-memory-add-dialog').waitFor({ state: 'detached', timeout: 15_000 })
  await page.getByTestId('project-memory').getByText('浏览器新增规则').waitFor({ timeout: 15_000 })
  assert.equal(await page.getByTestId('project-memory-count-rules').innerText(), '4')
  assert.equal(await page.getByTestId('project-memory-policies-rev').innerText(), 'policies r3')
  await page.unroute('**/api/cowork/memory/policies')
}

async function scenarioPlanOverride(page) {
  await page.getByTestId('project-memory-runparam-open-0').click()
  await page.getByTestId('run-params-dialog').waitFor({ timeout: 10_000 })
  assert.equal(await page.getByTestId('run-params-scope-plan').getAttribute('aria-selected'), 'true')

  let failSave = true
  await page.route('**/api/cowork/plans/*/run-params', async (route) => {
    if (!failSave) return route.continue()
    failSave = false
    await route.abort()
  })
  await page.getByTestId('run-params-save').click()
  await page.locator('.cwl-rp-foot [role="alert"]').waitFor({ timeout: 5_000 })
  await page.unroute('**/api/cowork/plans/*/run-params')

  await page.getByTestId('run-params-deadlines.heartbeatMinutes').fill('15')
  await page.getByTestId('run-params-rotation.softTokens').fill('300')
  await page.getByTestId('run-params-save').click()
  await page.getByTestId('run-params-dialog').waitFor({ state: 'detached', timeout: 15_000 })
  await page.getByTestId('panel-run-params').waitFor({ timeout: 15_000 })
  await page.getByTestId('panel-run-params').click()
  await page.getByTestId('run-params-dialog').waitFor({ timeout: 10_000 })
  assert.equal(await page.getByTestId('run-params-deadlines.heartbeatMinutes').inputValue(), '15')
  await page.getByTestId('run-params-dot-maxActiveTopics').waitFor({ timeout: 10_000 })
  await page.getByTestId('run-params-dot-rotation').waitFor({ timeout: 10_000 })
  await page.getByTestId('run-params-cancel').click()
  await page.getByTestId('run-params-dialog').waitFor({ state: 'detached', timeout: 10_000 })
}

export async function runTopicInteractions(page, fixtures) {
  await check('project-memory add-rule validates, reports failures in Chinese and persists through the real route', () => scenarioMemoryAddRule(page, fixtures))
  await check('run-params saves a plan override and marks it with the override dot', () => scenarioPlanOverride(page))
}
