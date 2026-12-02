/**
 * Faults for the browser-lane negative controls.
 *
 * A fault is a documented defect at a browser boundary — the panel network of
 * the real host page — never a change to `src/**` and never an inverted
 * assertion. `node scripts/evidence/browser-panel.mjs --fault <id>` installs the
 * fault's routes, runs only the registered scenario, and requires that
 * scenario's named check to fail with an `EXPECTED-FAILURE <scenario>:` line.
 *
 * Every entry is the negative control of one `passing` browser check in
 * `tests/acceptance/invariants.json`; the check's `negativeControl.fault` cites
 * the same id.
 */

/**
 * @typedef {object} BrowserFault
 * @property {string} id Stable fault id, also the negative-control id.
 * @property {string} scenario Manifest browser-scenario id the fault runs in.
 * @property {string} check The named check the fault must make fail.
 * @property {string} description What boundary is broken and why the check must notice.
 * @property {(page: import('playwright').Page) => Promise<void>} configure Install the fault's page routes.
 */

/**
 * Answer one panel route with an internal error.
 *
 * @param {import('playwright').Page} page Host page.
 * @param {string} pattern Playwright URL pattern.
 * @param {string} message Failure text the app must surface.
 * @returns {Promise<void>}
 */
async function failRoute(page, pattern, message) {
  await page.route(pattern, async (route) => {
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: { code: 'internal', message } }),
    })
  })
}

/** @type {Map<string, BrowserFault>} */
export const BROWSER_FAULTS = new Map([
  [
    'browser-inbox-resolve-500',
    {
      id: 'browser-inbox-resolve-500',
      scenario: 'panel-inbox',
      check: 'all four inbox request kinds are actionable from the master panel',
      description: 'The panel network refuses every inbox resolve with 500, so the first request row cannot change status and the four-kind check must fail.',
      configure: (page) => failRoute(page, '**/api/cowork.inbox.resolve', 'browser fault: inbox resolve'),
    },
  ],
  [
    'browser-topic-reopen-500',
    {
      id: 'browser-topic-reopen-500',
      scenario: 'topic-archive',
      check: 'the resolved topic restores to its original group from the card menu',
      description: 'The panel network refuses the reopen request with 500, so the resolved topic stays archived and the restore check must fail.',
      configure: (page) => failRoute(page, '**/api/cowork.topic.reopen', 'browser fault: topic reopen'),
    },
  ],
])
