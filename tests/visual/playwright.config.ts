/**
 * The visual regression lane's Playwright config (darwin only).
 *
 * This file lives inside `tests/visual/`, so Playwright resolves `testDir`
 * against its own directory; `'.'` is therefore the `tests/visual` directory
 * the plan names. Screenshots use the D4 path
 * (`tests/visual/__screenshots__/<spec>/<arg>-darwin.png`), which stays local
 * and is gitignored. Linux has no project and every spec skips on non-darwin:
 * the plan deliberately does not add `visual-linux` or a CI screenshot job.
 *
 * The browser is the version pinned by `@playwright/test` (same version as
 * `playwright`), never a channel install. Locale, timezone, device scale and
 * reduced motion are fixed so the two Macs that share the baselines render the
 * same page; animations and the caret are disabled at comparison time.
 */
import { defineConfig, devices } from '@playwright/test'

/** The fixed document scale; a Retina default would double every baseline. */
const DEVICE_SCALE_FACTOR = 1
/** Loopback port for the harness; the runner chooses a free one and passes it through. */
const PORT = Number(process.env.VISUAL_HARNESS_PORT ?? 4174)
const ORIGIN = `http://127.0.0.1:${String(PORT)}`
const EXTERNAL_SERVER = process.env.VISUAL_HARNESS_EXTERNAL_SERVER === '1'

export default defineConfig({
  testDir: '.',
  snapshotPathTemplate: '{testDir}/__screenshots__/{testFileName}/{arg}-{platform}{ext}',
  outputDir: './.output',
  forbidOnly: process.env.CI !== undefined,
  retries: 0,
  // A check never writes a missing baseline; only `npm run dev:visual-update`
  // passes `--update-snapshots` explicitly.
  updateSnapshots: 'none',
  reporter: [['list']],
  expect: {
    toHaveScreenshot: {
      maxDiffPixelRatio: 0.002,
      animations: 'disabled',
      caret: 'hide',
    },
  },
  use: {
    baseURL: ORIGIN,
    ...devices['Desktop Chrome'],
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    colorScheme: 'light',
    reducedMotion: 'reduce',
    trace: 'off',
    video: 'off',
  },
  // The runner starts the server itself in the gate's process group, so a
  // terminated gate also terminates the server. Direct Playwright runs keep
  // the built-in webServer fallback; external-server mode sets this static
  // `webServer` property to undefined. `.fallowrc.jsonc` declares
  // `harness/server.mjs` as a support entry because Playwright launches it as
  // a `webServer.command` string.
  webServer: EXTERNAL_SERVER
    ? undefined
    : {
        command: 'node harness/server.mjs',
        url: ORIGIN,
        // Never attach to a leftover server: a stale harness bundle would compare
        // screenshots from code that is no longer on screen.
        reuseExistingServer: false,
        timeout: 120_000,
      },
})
