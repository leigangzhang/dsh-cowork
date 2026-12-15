/**
 * Project memory and run params (migrated from the lab `params-memory.spec.ts`
 * expectations): the memory page groups rules, decisions, conventions, plan
 * summaries and activity-derived run-param changes; new rules write through
 * the panel route; the run-params dialog edits plan overrides and project
 * defaults, validates rows, honours the subagent-model rule lock and marks
 * overridden fields with blue dots.
 */
import { expect, test, type Page } from '@playwright/test'

const NOW = new Date('2026-12-05T09:16:00.000Z')
const VIEWPORTS = {
  wide: { width: 1440, height: 900, sidebar: '&sidebar=wide' },
  narrow: { width: 1024, height: 720, sidebar: '' },
} as const
type Size = keyof typeof VIEWPORTS

async function openApp(
  page: Page,
  options: { readonly theme?: 'light' | 'dark'; readonly size?: Size; readonly session?: string } = {},
): Promise<void> {
  const { theme = 'light', size = 'narrow', session = 'session-visual-app-memory' } = options
  await page.setViewportSize(VIEWPORTS[size])
  await page.clock.setFixedTime(NOW)
  await page.goto(`/?theme=${theme}&session=${session}${VIEWPORTS[size].sidebar}`)
  await expect(page.getByTestId('cowork-panel')).toBeVisible()
  await expect(page.getByTestId('plan-views')).toBeVisible()
}

async function openMemory(
  page: Page,
  options: { readonly theme?: 'light' | 'dark'; readonly size?: Size; readonly session?: string } = {},
): Promise<void> {
  await openApp(page, options)
  await page.getByTestId('panel-tab-memory').click()
  await expect(page.getByTestId('project-memory')).toBeVisible()
}

async function openRunParams(page: Page): Promise<void> {
  await page.getByTestId('panel-run-params').click()
  await expect(page.getByTestId('run-params-dialog')).toBeVisible()
}

test('项目记忆：分类计数、规则强制状态、决策、约定、计划摘要与变更记录', async ({ page }) => {
  await openMemory(page, { session: 'session-visual-app-memory-content' })
  await expect(page.getByTestId('project-memory-count-rules')).toHaveText('3')
  await expect(page.getByTestId('project-memory-count-decisions')).toHaveText('2')
  await expect(page.getByTestId('project-memory-count-conventions')).toHaveText('1')
  await expect(page.getByTestId('project-memory-count-plan-summary')).toHaveText('1')
  await expect(page.getByTestId('project-memory-count-changes')).toHaveText('1')
  await expect(page.getByTestId('project-memory-policies-rev')).toHaveText('policies r2')

  await expect(page.getByTestId('project-memory-policy-policy-1')).toContainText('不要改 docs/protocol.md')
  await expect(page.getByTestId('project-memory-policy-state-policy-1')).toHaveText('写在任务契约')
  await expect(page.getByTestId('project-memory-policy-meta-policy-1')).toContainText('r1 · 来自计划 v1')
  await expect(page.getByTestId('project-memory-policy-meta-policy-1')).toHaveAttribute('title', /强制方式|创建于/)

  await expect(page.getByTestId('project-memory-policy-r2')).toHaveAttribute('data-enforced', 'true')
  await expect(page.getByTestId('project-memory-policy-r2')).toContainText('子代理模型用 deepseek-flash')
  await expect(page.getByTestId('project-memory-policy-state-r2')).toHaveText('已强制')
  await expect(page.getByTestId('project-memory-policy-meta-r2')).toContainText('送达 1/2')
  await expect(page.getByTestId('project-memory-policy-meta-r2')).toContainText('违反 2 次')
  await expect(page.getByTestId('project-memory-policy-meta-r2')).toHaveAttribute('title', /原话：「子代理别用 pro」/)
  await expect(page.getByTestId('project-memory-policy-quote-r2')).toHaveText('在主会话中查看')
  await page.getByTestId('project-memory-policy-quote-r2').click()
  await expect(page.getByTestId('memory-feedback')).toHaveText('当前宿主没有提供会话导航服务，无法打开引用来源会话。')

  await expect(page.getByTestId('project-memory-runparam-rule-0')).toContainText('09:00–12:00 不开新会话')
  await expect(page.getByTestId('project-memory-runparam-rule-0')).toContainText('来自运行参数')
  await expect(page.getByTestId('project-memory-runparam-rule-0')).toContainText('已强制')

  await expect(page.getByTestId('project-memory-decision-D1')).toContainText('统一收件箱')
  await expect(page.getByTestId('project-memory-decision-D1')).toContainText('已落地 · 2026-12-05')
  await expect(page.getByTestId('project-memory-decision-D1')).toContainText('功能')
  await expect(page.getByTestId('project-memory-decision-D2')).toContainText('回退旧收件箱')
  await expect(page.getByTestId('project-memory-decision-D2')).toContainText('已驳回 · 2026-12-04')
  await expect(page.getByTestId('project-memory-decision-open-D1')).toBeVisible()

  await expect(page.getByTestId('project-memory-convention-c1')).toContainText('改动前先读契约')
  await expect(page.getByTestId('project-memory-convention-c1')).toContainText('docs/protocol.md')
  await expect(page.getByTestId('project-memory-plan-summary-plan-old')).toContainText('旧计划')
  await expect(page.getByTestId('project-memory-plan-summary-plan-old')).toContainText('已完成')
  await expect(page.getByTestId('project-memory-plan-summary-plan-old')).toContainText('活跃 12 分钟')
  await expect(page.getByTestId('project-memory-plan-summary-plan-old')).toContainText('42k token')
  await expect(page.getByTestId('project-memory-plan-summary-plan-old')).toContainText('重规划 2 次')
  await expect(page.getByTestId('project-memory-plan-summary-plan-old')).toContainText('完成 3 / 取消 1')

  await expect(page.getByTestId('project-memory-run-params-0')).toContainText('项目默认运行参数已更新，覆盖 1 项')
  await expect(page.getByTestId('project-memory-run-params-0')).toContainText('项目默认')
  await expect(page.getByTestId('project-memory-run-params-0')).toContainText('运行参数 · 项目默认')
  await expect(page.getByTestId('project-memory-section-changes')).toContainText('仅项目默认的运行参数变更')
})

test('项目记忆：分类导航点击定位并保留选中态，决策按钮走 pending seam 不报错', async ({ page }) => {
  await openMemory(page, { session: 'session-visual-app-memory-nav' })
  await page.getByTestId('project-memory-nav-changes').click()
  await expect(page.getByTestId('project-memory-nav-changes')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('project-memory-section-changes')).toBeInViewport()
  await page.getByTestId('project-memory-nav-rules').click()
  await expect(page.getByTestId('project-memory-nav-rules')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('project-memory-section-rules')).toBeInViewport()
  await page.getByTestId('project-memory-decision-open-D1').click()
  await expect(page.getByTestId('panel-tab-documents')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('document-tab')).toBeVisible()
  await expect(page.getByTestId('document-path')).toHaveText('docs/decisions/unified-inbox.md')
})

test('项目记忆：新增规则校验空值、保存后刷新为来自项目记忆的新规则', async ({ page }) => {
  await openMemory(page, { session: 'session-visual-app-memory-add' })
  await page.getByTestId('project-memory-add').click()
  await expect(page.getByTestId('project-memory-add-dialog')).toBeVisible()
  await page.getByTestId('project-memory-add-submit').click()
  await expect(page.locator('.cwl-mem-dialog-error')).toHaveText('规则不能为空。')
  await page.getByTestId('project-memory-add-input').fill('不要新增依赖')
  await page.getByTestId('project-memory-add-submit').click()
  await expect(page.getByTestId('project-memory-add-dialog')).toHaveCount(0)
  await expect(page.getByTestId('project-memory-policy-policy-3')).toContainText('不要新增依赖')
  await expect(page.getByTestId('project-memory-policy-state-policy-3')).toHaveText('写在任务契约')
  await expect(page.getByTestId('project-memory-policy-meta-policy-3')).toContainText('r3 · 来自你在项目记忆')
  await expect(page.getByTestId('project-memory-policies-rev')).toHaveText('policies r3')
  await expect(page.getByTestId('project-memory-count-rules')).toHaveText('4')
})

test('项目记忆：打开运行参数跳到计划页并弹出被规则锁定的编辑弹窗', async ({ page }) => {
  await openMemory(page, { session: 'session-visual-app-memory-open-params' })
  await page.getByTestId('project-memory-runparam-open-0').click()
  await expect(page.getByTestId('panel-tab-plan')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('run-params-dialog')).toBeVisible()
  await expect(page.getByTestId('run-params-scope-plan')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('run-params-lock')).toHaveText('规则 r2')
  await expect(page.getByTestId('run-params-subagentModel')).toBeDisabled()
  await expect(page.getByTestId('run-params-subagentModel')).toHaveValue('deepseek-flash')
  await expect(page.getByTestId('run-params-dot-maxActiveTopics')).toBeVisible()
})

test('运行参数弹窗：只从页头图标打开，取消与 Esc 放弃修改且不会自己弹出', async ({ page }) => {
  await openApp(page, { session: 'session-visual-app-runparams-close' })
  await expect(page.getByTestId('run-params-dialog')).toHaveCount(0)
  await openRunParams(page)
  await expect(page.locator('.cwl-rp-foot-note')).toContainText('.dsh-cowork/events.jsonl')
  await expect(page.locator('.cwl-rp-foot-note')).toContainText('计划覆盖不产生变更记录')
  await expect(page.getByTestId('run-params-maxActiveTopics')).toHaveText('2')
  await page.getByTestId('run-params-lowRiskSelfMerge').click()
  await page.getByTestId('run-params-cancel').click()
  await expect(page.getByTestId('run-params-dialog')).toHaveCount(0)
  await page.getByTestId('panel-tab-activity').click()
  await page.getByTestId('panel-tab-plan').click()
  await expect(page.getByTestId('run-params-dialog')).toHaveCount(0)
  await openRunParams(page)
  await expect(page.getByTestId('run-params-lowRiskSelfMerge')).toHaveAttribute('aria-checked', 'false')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('run-params-dialog')).toHaveCount(0)
})

test('运行参数弹窗：非法值保存后行下中文报错且不关弹窗，改对后保存关闭并按投影刷新', async ({ page }) => {
  await openApp(page, { session: 'session-visual-app-runparams-plan' })
  await openRunParams(page)
  await expect(page.getByTestId('run-params-scope-plan')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('run-params-dot-maxActiveTopics')).toBeVisible()
  await expect(page.getByTestId('run-params-dot-lowRiskSelfMerge')).toHaveCount(0)
  await page.getByTestId('run-params-deadlines.heartbeatMinutes').fill('0')
  await page.getByTestId('run-params-save').click()
  await expect(page.getByTestId('run-params-error-deadlines-heartbeatMinutes')).toContainText('心跳间隔上限')
  await expect(page.getByTestId('run-params-error-deadlines-heartbeatMinutes')).toContainText('超出允许范围')
  await expect(page.getByTestId('run-params-dialog')).toBeVisible()
  await page.getByTestId('run-params-deadlines.heartbeatMinutes').fill('15')
  await page.getByTestId('run-params-maxActiveTopics-plus').click()
  await page.getByTestId('run-params-maxActiveTopics-plus').click()
  await expect(page.getByTestId('run-params-maxActiveTopics')).toHaveText('4')
  await page.getByTestId('run-params-save').click()
  await expect(page.getByTestId('run-params-dialog')).toHaveCount(0)
  await openRunParams(page)
  await expect(page.getByTestId('run-params-maxActiveTopics')).toHaveText('4')
  await expect(page.getByTestId('run-params-dot-maxActiveTopics')).toBeVisible()
  await page.keyboard.press('Escape')
})

test('运行参数弹窗：项目默认保存后写入变更记录，项目记忆显示新记录', async ({ page }) => {
  await openApp(page, { session: 'session-visual-app-runparams-default' })
  await openRunParams(page)
  await page.getByTestId('run-params-scope-project').click()
  await expect(page.getByTestId('run-params-scope-project')).toHaveAttribute('aria-selected', 'true')
  await page.getByTestId('run-params-watchdogTickSeconds').fill('120')
  await page.getByTestId('run-params-save').click()
  await expect(page.getByTestId('run-params-dialog')).toHaveCount(0)
  await openRunParams(page)
  await expect(page.getByTestId('run-params-watchdogTickSeconds')).toHaveValue('120')
  await expect(page.getByTestId('run-params-dot-watchdogTickSeconds')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.getByTestId('panel-tab-activity').click()
  await expect(page.getByTestId('activity-stream')).toContainText('运行参数 · 项目默认')
  await page.getByTestId('panel-tab-memory').click()
  await expect(page.getByTestId('project-memory-run-params-0')).toContainText('项目默认运行参数已更新，覆盖 1 项')
  await expect(page.getByTestId('project-memory-run-params-0')).toContainText('项目默认')
})

for (const theme of ['light', 'dark'] as const) {
  for (const size of Object.keys(VIEWPORTS) as Size[]) {
    test(`截图基线：项目记忆 / ${theme} / ${size}`, async ({ page }) => {
      await openMemory(page, { theme, size, session: 'session-visual-app-memory-shots' })
      await page.evaluate(() => document.fonts.ready)
      await page.mouse.move(0, 0)
      await expect(page.getByTestId('cowork-panel')).toHaveScreenshot(`project-memory-${theme}-${size}.png`)
    })

    test(`截图基线：运行参数编辑 / ${theme} / ${size}`, async ({ page }) => {
      await openApp(page, { theme, size, session: 'session-visual-app-params-shots' })
      await openRunParams(page)
      await expect(page.getByTestId('run-params-save')).toBeVisible()
      await page.evaluate(() => document.fonts.ready)
      await page.mouse.move(0, 0)
      await expect(page).toHaveScreenshot(`run-params-${theme}-${size}.png`)
    })
  }
}
