import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runBrowserLane } from '../../scripts/lanes/browser-panel.mjs'
import { errorMessage, openHostPage } from '../../scripts/lib/ui-capture-support.mjs'

const panelTimeoutMs = 15_000
const host = { authenticatedUrl: 'synthetic-host' }

const response = (status) => ({
  status: () => status,
  request: () => ({ method: () => 'GET' }),
  url: () => 'http://localhost/synthetic',
})

function pageFixture({ failure, failAt, visible = false } = {}) {
  const page = new EventEmitter()
  const events = []
  const wait = (stage, timeout) => {
    events.push([stage, timeout])
    if (stage === failAt) throw failure
  }
  const footer = {
    waitFor: async ({ timeout }) => wait('footer', timeout),
    click: async () => {
      page.emit('pageerror', new Error('private page text'))
      page.emit('response', response(200))
      page.emit('response', response(503))
      wait('click')
    },
  }
  Object.assign(page, {
    addLocatorHandler: async () => {},
    coverage: { startJSCoverage: async () => {} },
    goto: async () => wait('navigation'),
    locator: () => ({ first: () => ({ waitFor: async ({ timeout }) => wait('composer', timeout) }) }),
    getByRole: (role) => role === 'dialog' ? { count: async () => 0 } : footer,
    getByTestId: (id) => ({
      isVisible: async () => visible,
      waitFor: async ({ timeout }) => wait(id, timeout),
    }),
  })
  return { page, events }
}

const manifest = JSON.parse(readFileSync(new URL('../../tests/browser/manifest.json', import.meta.url), 'utf8'))

function faultLane(page) {
  const browser = {
    newContext: async () => ({ newPage: async () => page }),
    close: async () => {},
  }
  return runBrowserLane({
    chromium: { launch: async () => browser },
    probe: { stdout: 'synthetic' },
    manifest,
    ledger: new Map(),
    options: { fault: 'browser-inbox-resolve-500' },
    deps: {
      startModel: async () => ({ setHandler() {}, close: async () => {} }),
      startHost: async () => ({ ...host, origin: 'http://localhost', stop: async () => {} }),
    },
  })
}

async function hostResponse(url) {
  const value = url.endsWith('workspace/create')
    ? { workspace: { workspaceId: 'synthetic-workspace' } }
    : { sessionId: 'synthetic-session' }
  return { json: async () => ({ result: { ok: true, value } }) }
}

test('a faulted lane reports a startup timeout without claiming the negative control passed', async (t) => {
  const failure = new Error('private diagnostic text')
  failure.name = 'TimeoutError'
  const { page } = pageFixture({ failure, failAt: 'cw-panel' })
  const previousExitCode = process.exitCode
  const previousActions = process.env.GITHUB_ACTIONS
  t.after(() => {
    process.exitCode = previousExitCode
    if (previousActions === undefined) delete process.env.GITHUB_ACTIONS
    else process.env.GITHUB_ACTIONS = previousActions
  })
  process.env.GITHUB_ACTIONS = 'true'
  process.exitCode = 0
  t.mock.method(globalThis, 'fetch', hostResponse)
  const stderr = t.mock.method(console, 'error', () => {})
  const stdout = t.mock.method(console, 'log', () => {})
  await faultLane(page)
  assert.equal(process.exitCode, 1)
  const output = [...stderr.mock.calls, ...stdout.mock.calls].flatMap((call) => call.arguments).join('\n')
  assert.equal(output.includes('private'), false)
  assert.equal(output.includes('EXPECTED-FAILURE'), false)
  assert.match(output, /^::error::FAIL browser fault browser-inbox-resolve-500: panel startup stage=panel-wait root=cw-panel kind=timeout pageErrors=1 httpErrors=1$/mu)
})

test('non-Error startup rejections retain their identity and never expose their text', async () => {
  for (const failure of ['private diagnostic text', { message: 'private diagnostic text' }, null]) {
    const { page } = pageFixture({ failure, failAt: 'navigation' })
    await assert.rejects(openHostPage(page, host, panelTimeoutMs), (error) => error === failure)
    assert.equal(errorMessage(failure), 'non-Error rejection')
  }
})

test('panel startup distinguishes click and root failures without disclosing page data', async () => {
  for (const [failAt, root, stage] of [
    ['click', 'cw-panel', 'footer-click'],
    ['cw-panel', 'cw-panel', 'panel-wait'],
    ['plan-panel', 'plan-panel', 'panel-wait'],
  ]) {
    const failure = new Error('private diagnostic text')
    failure.name = failAt === 'click' ? 'private error name' : 'TimeoutError'
    const { page, events } = pageFixture({ failure, failAt })
    const existing = () => {}
    page.on('pageerror', existing)
    await assert.rejects(openHostPage(page, host, panelTimeoutMs, root), (error) => error === failure)
    const kind = failAt === 'click' ? 'error' : 'timeout'
    const expected = `panel startup stage=${stage} root=${root} kind=${kind} pageErrors=1 httpErrors=1`
    assert.equal(errorMessage(failure) === expected, true, 'missing or unsafe startup diagnostic')
    assert.deepEqual(page.listeners('pageerror'), [existing])
    assert.equal(page.listenerCount('response'), 0)
    assert.deepEqual(events[2], ['footer', panelTimeoutMs])
    if (failAt !== 'click') assert.deepEqual(events.at(-1), [root, panelTimeoutMs])
  }
})

test('startup diagnostics allow only known roots and remove listeners after early failure', async () => {
  const failure = new Error('private diagnostic text')
  const { page } = pageFixture({ failure, failAt: 'navigation' })
  await assert.rejects(openHostPage(page, host, panelTimeoutMs, 'private root'), (error) => error === failure)
  assert.equal(errorMessage(failure) === 'panel startup stage=navigation root=other kind=error pageErrors=0 httpErrors=0', true)
  assert.equal(page.listenerCount('pageerror'), 0)
  assert.equal(page.listenerCount('response'), 0)
})

test('successful startup preserves the visible-panel shortcut and original wait budgets', async () => {
  for (const visible of [true, false]) {
    const { page, events } = pageFixture({ visible })
    assert.equal(await openHostPage(page, host, panelTimeoutMs), page)
    const expected = [['navigation', undefined], ['composer', 30_000]]
    if (!visible) expected.push(['footer', panelTimeoutMs], ['click', undefined], ['cw-panel', panelTimeoutMs])
    assert.deepEqual(events, expected)
    assert.equal(page.listenerCount('pageerror'), 0)
    assert.equal(page.listenerCount('response'), 0)
  }
})
