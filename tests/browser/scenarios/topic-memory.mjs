/** superAgent-on host: run-params defaults and project memory rules/decisions/conventions/summary. */
import assert from 'node:assert/strict'
import { check } from '../support/checks.mjs'
import { waitForDocumentPath } from './document-shared.mjs'
import { backToPlan, openMemoryPage, openPanelTab } from './topic-shared.mjs'

async function scenarioRunParamsDefaults(page) {
  await openPanelTab(page, 'plan')
  await page.getByTestId('run-params-dialog').waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {})
  await page.getByTestId('panel-run-params').click()
  await page.getByTestId('run-params-dialog').waitFor({ timeout: 10_000 })
  assert.equal(await page.getByTestId('run-params-lock').innerText(), '规则 policy-browser-2')
  assert.equal(await page.getByTestId('run-params-subagentModel').isDisabled(), true)
  await page.getByTestId('run-params-scope-project').click()
  await page.getByTestId('run-params-deadlines.heartbeatMinutes').fill('0')
  await page.getByTestId('run-params-save').click()
  await page.getByTestId('run-params-error-deadlines-heartbeatMinutes').waitFor({ timeout: 10_000 })
  assert.match(await page.getByTestId('run-params-error-deadlines-heartbeatMinutes').innerText(), /超出允许范围/)
  await page.getByTestId('run-params-dialog').waitFor()

  await page.getByTestId('run-params-deadlines.heartbeatMinutes').fill('15')
  await page.getByTestId('run-params-watchdogTickSeconds').fill('120')
  await page.getByTestId('run-params-save').click()
  await page.getByTestId('run-params-dialog').waitFor({ state: 'detached', timeout: 15_000 })

  await page.getByTestId('panel-run-params').click()
  await page.getByTestId('run-params-dialog').waitFor({ timeout: 10_000 })
  await page.getByTestId('run-params-scope-project').click()
  // The dialog reopens before the post-save snapshot refresh settles; wait for
  // the project default to arrive instead of racing the reload.
  await page.waitForFunction(() => {
    const input = document.querySelector('[data-testid="run-params-watchdogTickSeconds"]')
    return input instanceof HTMLInputElement && input.value === '120'
  }, null, { timeout: 10_000 })
  assert.equal(await page.getByTestId('run-params-watchdogTickSeconds').inputValue(), '120')
  await page.getByTestId('run-params-cancel').click()
  await page.getByTestId('run-params-dialog').waitFor({ state: 'detached', timeout: 10_000 })
}

async function scenarioMemoryPage(page, fixtures) {
  const memoryRoute = /\/api\/cowork\/memory(\?|$)/
  await page.route(memoryRoute, async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    body.rules = body.rules.map((rule) => rule.policy.policyId === 'policy-browser-2'
      ? { ...rule, source: { kind: 'user', sessionId: fixtures.primarySessionId, quote: '子代理固定用 flash', interjectionId: 'ij-browser-policy' } }
      : rule)
    await route.fulfill({ response, json: body })
  })
  await openMemoryPage(page)
  await page.getByTestId('project-memory-section-rules').waitFor({ timeout: 10_000 })
  assert.equal(await page.getByTestId('project-memory-count-rules').innerText(), '3')
  assert.equal(await page.getByTestId('project-memory-count-decisions').innerText(), '1')
  assert.equal(await page.getByTestId('project-memory-count-conventions').innerText(), '1')
  assert.equal(await page.getByTestId('project-memory-count-plan-summary').innerText(), '1')
  assert.equal(await page.getByTestId('project-memory-count-changes').innerText(), '2')
  assert.equal(await page.getByTestId('project-memory-policies-rev').innerText(), 'policies r2')

  assert.match(await page.getByTestId('project-memory-policy-policy-browser-1').innerText(), /不要改协议文档/)
  assert.equal(await page.getByTestId('project-memory-policy-state-policy-browser-1').innerText(), '写在任务契约')
  assert.match(await page.getByTestId('project-memory-policy-policy-browser-2').innerText(), /子代理模型固定用 deepseek-flash/)
  assert.equal(await page.getByTestId('project-memory-policy-policy-browser-2').getAttribute('data-enforced'), 'true')
  assert.equal(await page.getByTestId('project-memory-policy-state-policy-browser-2').innerText(), '已强制')
  assert.match(await page.getByTestId('project-memory-runparam-rule-0').innerText(), /09:00–12:00 不开新会话/)

  assert.match(await page.getByTestId('project-memory-decision-D1').innerText(), /统一收件箱/)
  assert.match(await page.getByTestId('project-memory-decision-D1').innerText(), /提案/)
  assert.match(await page.getByTestId('project-memory-convention-conv-browser-1').innerText(), /改动前先读契约/)
  assert.match(await page.getByTestId('project-memory-plan-summary-plan-browser-old').innerText(), /旧计划/)
  assert.match(await page.getByTestId('project-memory-plan-summary-plan-browser-old').innerText(), /已完成/)
  assert.match(await page.getByTestId('project-memory-run-params-0').innerText(), /项目默认运行参数已更新/)
  assert.equal(await page.getByTestId('project-memory').getByTestId('panel-empty').count(), 0)

  const quote = page.getByTestId('project-memory-policy-quote-policy-browser-2')
  await quote.waitFor({ timeout: 10_000 })
  await quote.click()
  const feedback = page.getByTestId('memory-feedback')
  await feedback.waitFor({ timeout: 5_000 })
  assert.match(await feedback.innerText(), /已切换到引用来源会话/)
  await page.unroute(memoryRoute)

  await page.getByTestId('project-memory-nav-changes').click()
  assert.equal(await page.getByTestId('project-memory-nav-changes').getAttribute('aria-pressed'), 'true')
  await page.getByTestId('project-memory-nav-rules').click()
  assert.equal(await page.getByTestId('project-memory-nav-rules').getAttribute('aria-pressed'), 'true')
  await page.getByTestId('project-memory-decision-open-D1').click()
  // Opening a decision document consumes the pending seam: the shell switches
  // to the 工作项 tab and shows the decision record.
  await waitForDocumentPath(page, '.agents/notes/proposed/feature/2026-12-05-D1.md')
  await page.getByTestId('panel-tab-memory').click()
  await page.getByTestId('project-memory').waitFor({ timeout: 5_000 })

  await page.getByTestId('project-memory-runparam-open-0').click()
  await page.getByTestId('run-params-dialog').waitFor({ timeout: 10_000 })
  await page.keyboard.press('Escape')
  await page.getByTestId('run-params-dialog').waitFor({ state: 'detached', timeout: 10_000 })
  await backToPlan(page)
}

export async function runTopicMemory(page, fixtures) {
  await check('run-params defaults validate in Chinese and persist through the real host route', () => scenarioRunParamsDefaults(page))
  await check('project memory shows rules, decisions, conventions, plan summary and run-param change rows', () => scenarioMemoryPage(page, fixtures))
}
