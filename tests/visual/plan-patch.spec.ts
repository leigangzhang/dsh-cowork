/**
 * DAG patch preview (migrated from the lab `plan-patch.spec.ts`): an open
 * proposal for the fixture plan splits T2 into T2a → T2b and adds T5. The bar
 * shows the reason and counts, node/edge diffs overlay the graph, hiding the
 * preview restores the graph, and applying/rejecting resolves the proposal.
 */
import { expect, test, type Page } from '@playwright/test'

const NOW = new Date('2026-12-05T09:16:00.000Z')
const VIEWPORTS = {
  wide: { width: 1440, height: 900 },
  narrow: { width: 1024, height: 720 },
} as const

async function openPatched(
  page: Page,
  theme = 'light',
  session = 'session-visual-plan-patch',
): Promise<void> {
  await page.clock.setFixedTime(NOW)
  await page.goto(`/?theme=${theme}&session=${session}`)
  await expect(page.getByTestId('plan-views')).toBeVisible()
  await page.getByTestId('dag-patch-preview-toggle').click()
  await expect(page.getByTestId('dag-patch')).toBeVisible()
}

test('补丁预览：补丁条、节点标记、边的增删', async ({ page }) => {
  await openPatched(page)
  const bar = page.getByTestId('dag-patch')
  await expect(bar).toContainText('收件箱截图基线拆成两步')
  await expect(page.getByTestId('dag-patch-counts')).toHaveText('新增 3 · 修改 0 · 取消 1')
  await expect(page.getByTestId('dag-node-T2')).toHaveAttribute('data-diff', 'removed')
  for (const id of ['T2a', 'T2b', 'T5']) {
    await expect(page.getByTestId(`dag-node-${id}`)).toHaveAttribute('data-diff', 'added')
  }
  await expect(page.locator('.react-flow__edge.cwl-dag-edge-added')).toHaveCount(3)
  await expect(page.locator('.react-flow__edge.cwl-dag-edge-removed')).toHaveCount(1)

  await page.getByTestId('dag-node-T2a').click()
  await expect(page.getByTestId('dag-detail')).toContainText('补丁新增')
})

test('补丁预览：隐藏预览回到原图', async ({ page }) => {
  await openPatched(page)
  await page.getByTestId('dag-patch-toggle').click()
  await expect(page.getByTestId('dag-node-T2a')).toHaveCount(0)
  await expect(page.getByTestId('dag-node-T2')).not.toHaveAttribute('data-diff', /.+/)
  await page.getByTestId('dag-patch-preview-toggle').click()
  await expect(page.getByTestId('dag-node-T2a')).toBeVisible()
})

test('补丁预览：批准后应用补丁', async ({ page }) => {
  await openPatched(page, 'light', 'session-visual-plan-patch-apply')
  await page.getByTestId('dag-patch-apply').click()
  await expect(page.getByTestId('dag-patch')).toHaveCount(0)
  await expect(page.getByTestId('dag-node-T2')).toHaveAttribute('data-status', 'cancelled')
  for (const id of ['T2a', 'T2b', 'T5']) {
    await expect(page.getByTestId(`dag-node-${id}`)).toHaveAttribute('data-status', 'pending')
    await expect(page.getByTestId(`dag-node-${id}`)).not.toHaveAttribute('data-diff', /.+/)
  }
})

test('补丁预览：驳回后原图不变', async ({ page }) => {
  await openPatched(page, 'light', 'session-visual-plan-patch-reject')
  await page.getByTestId('dag-patch-reject').click()
  await expect(page.getByTestId('dag-patch')).toHaveCount(0)
  await expect(page.getByTestId('dag-node-T2a')).toHaveCount(0)
  await expect(page.getByTestId('dag-node-T2')).toHaveAttribute('data-status', 'pending')
})

for (const theme of ['light', 'dark'] as const) {
  for (const [size, viewport] of Object.entries(VIEWPORTS)) {
    test(`截图基线：DAG 补丁预览 / ${theme} / ${size}`, async ({ page }) => {
      await page.setViewportSize(viewport)
      await openPatched(page, theme)
      await page.mouse.move(0, 0)
      await expect(page.getByTestId('plan-views')).toHaveScreenshot(`plan-patch-${theme}-${size}.png`)
    })
  }
}
