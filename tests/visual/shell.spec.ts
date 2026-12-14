/**
 * The shell visual spec: the host chrome plus the Cowork panel in the four
 * states the plan names — light/dark × wide/narrow.
 *
 * The wide state gives the sidebar 70% of the window, so the panel's own two
 * column layout (>= 620px) is what the baseline captures; the narrow state
 * keeps the shell's default width and captures the single-column layout. The
 * clock is fixed because the panel renders relative timestamps; fixtures are
 * pinned to the same instant in `harness/fixtures.mjs`.
 *
 * Screenshots are darwin-only: the baselines are local files on the heavy Mac,
 * and PLAN-V0.7 D4 rejects a linux lane and cloud-generated baselines.
 */
import { expect, test } from '@playwright/test'

test.skip(process.platform !== 'darwin', 'visual baselines are darwin only (PLAN-V0.7 D4)')

/** The pinned instant the fixture timestamps are written against. */
const NOW = new Date('2026-06-15T04:00:00.000Z')

/** The two window sizes the shell spec covers. */
const VIEWPORTS = {
  wide: { width: 1440, height: 900 },
  narrow: { width: 1024, height: 720 },
} as const

for (const theme of ['light', 'dark'] as const) {
  for (const [size, viewport] of Object.entries(VIEWPORTS)) {
    test(`shell ${theme} / ${size}`, async ({ page }) => {
      await page.clock.setFixedTime(NOW)
      await page.setViewportSize(viewport)
      const sidebar = size === 'wide' ? '&sidebar=wide' : ''
      await page.goto(`/?theme=${theme}&session=session-visual-shell${sidebar}`)

      await expect(page.getByTestId('host-shell')).toBeVisible()
      await expect(page.getByTestId('host-theme')).toHaveText(theme === 'dark' ? '暗色' : '亮色')
      await expect(page.getByTestId('sidebar-tab-cowork')).toHaveAttribute('aria-selected', 'true')

      // The panel only reaches `default` after the overview route answers, and
      // the inbox title renders once its own route answers; both must settle
      // before a screenshot can be compared.
      await expect(page.getByTestId('cw-panel')).toHaveAttribute('data-surface', 'default')
      await expect(page.getByTestId('cw-panel')).toHaveAttribute('data-width-mode', size === 'wide' ? 'wide' : 'narrow')
      await expect(page.getByTestId('cw-tabs').getByRole('tab')).toHaveText(['主题', '工作项', '活动记录', '项目记忆'])
      // Wide shows the inbox column, so its empty surface proves the second
      // route settled; narrow hides the inbox behind the banner by design.
      if (size === 'wide') {
        await expect(page.getByTestId('cw-inbox-empty')).toBeVisible()
      } else {
        await expect(page.getByTestId('cw-needs-you-banner')).toBeVisible()
      }
      await page.evaluate(() => document.fonts.ready)

      await expect(page).toHaveScreenshot(`shell-${theme}-${size}.png`, { fullPage: true })
    })
  }
}
