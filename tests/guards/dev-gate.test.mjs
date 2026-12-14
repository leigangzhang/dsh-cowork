import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs'
import '../support/ts-hook.mjs'
import { BUSINESS_TOOLS, BUSINESS_TOOL_ORDER, LEGACY_TOOL_ORDER, PANEL_PATHS } from '../support/public-surface.mjs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The assembly under test is `src/app/apply.ts`, so this test loads the real
// `apply()`. Two loader duties make that possible under `node --test`:
//  (a) index.ts imports its siblings with the build's `.js` specifiers, which
//      Node's type stripping does not retry as `.ts`;
//  (b) the runners it constructs use TypeScript parameter properties, which
//      strip-only mode rejects — transform mode is required.
// Everything else (dsh-tools, schemastery) resolves from the links that
// `npm run build` creates, like tests/api-read.test.mjs already relies on.

const { apply, Config, normalizeConfig } = await import('../../src/app/apply.ts')
const { CONFIG_DEFAULTS } = await import('../../src/app/config.ts')
const { panelProbeRequest, panelRoutePathname } = await import('../../src/dev/panel-probe.ts')
const { DEFAULT_ISOLATION_PROVIDER } = await import('../../src/platform/tool-runtime.ts')
const { CLONE_ISOLATION_PROVIDER } = await import('../../src/domains/isolation/checkout.ts')
const { OVERVIEW_PATH } = await import('../../src/panel/api-contract.ts')
const { CAPABILITY_PROMISES } = await import('../../src/platform/capabilities.ts')

const packageJson = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))

/** The three runtime presets the business surface registers. */
const BUSINESS_PRESETS = ['cowork-master', 'cowork-reviewer', 'cowork-topic']

/** The opt-in dev surface: health plus the M12 E2E run/status pair, nothing else. */
const DEV_ROUTES = [
  '/dsh-cowork/probe/health',
]

/** Entry-point budget: the index must stay a readable orchestration layer. */
const INDEX_BUDGET_BYTES = 30 * 1024

const sorted = (values) => [...values].sort()

/** The twenty-nine legacy tools when the plan switch is off. */
const LEGACY_TOOLS = sorted(LEGACY_TOOL_ORDER)

/** The existing planTools promise phrases, lower-cased for persona checks. */
const PLAN_TOOL_PROMISES = CAPABILITY_PROMISES
  .filter((promise) => promise.capability === 'planTools')
  .flatMap((promise) => promise.phrases.map((phrase) => phrase.toLowerCase()))

/** The rendered persona text of one registered preset. */
function personaOf(host, presetId) {
  const preset = host.presets.find((entry) => entry.id === presetId)
  return preset.plugins.find((row) => row.id === 'persona').config.prefix
}

/** A config shaped like the parsed `Config`; `apply` reads the fields directly. */
function config(enableDevRoutes, superAgent = false) {
  return {
    repoPath: '',
    promptTimeoutMs: 120_000,
    // Accepted for profile compatibility; still normalizes cleanly.
    storeRelativePath: '.dsh-cowork/probe/store.json',
    worktreeRelativePath: '.dsh-cowork/worktrees/probe',
    enableDevRoutes,
    superAgent,
  }
}

/**
 * Minimal host: records what `apply()` registers instead of serving it.
 * `effect` runs the callback immediately like Cordis does, and keeps its
 * disposer so the teardown path can be exercised.
 */
function fakeHost(options = {}) {
  const routes = []
  const fetchRoutes = []
  const tools = []
  const listeners = []
  const presets = []
  const effects = []
  const provided = new Map()
  const intervals = []
  const connection = {
    fetch: {
      register(route) {
        fetchRoutes.push(route)
        return () => {}
      },
    },
  }
  const ctx = {
    get: (name) => (name === 'connection' ? connection : provided.get(name)),
    effect(callback, label) {
      const disposer = callback()
      effects.push({ label, disposer })
      return disposer
    },
    provide(name, value) {
      provided.set(name, value)
      return () => {
        provided.delete(name)
      }
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {
          const at = routes.indexOf(route)
          if (at >= 0) routes.splice(at, 1)
        }
      },
    },
    tools: {
      register(tool) {
        tools.push(tool)
        return () => {}
      },
    },
    on(name, handler) {
      const entry = { name, handler }
      listeners.push(entry)
      return () => {
        const at = listeners.indexOf(entry)
        if (at >= 0) listeners.splice(at, 1)
      }
    },
    logger: { info() {}, warn() {} },
    sessionController: { list: async () => ({ items: [] }) },
    workspaceRegistry: {},
    agentPresets: {
      list: async () => presets,
      remoteExportList: async () => ({
        presets: presets.map((preset) => ({ ...preset, isDefault: preset.id === 'cowork-master' })),
      }),
      register: async (definition) => {
        presets.push(definition)
        return async () => {}
      },
    },
    agents: { list: () => [] },
  }
  if (options.noTimer !== true) {
    ctx.interval = (callback, delayMs) => {
      const entry = { callback, delayMs, stopped: false }
      intervals.push(entry)
      return () => {
        entry.stopped = true
      }
    }
  }
  return { ctx, routes, fetchRoutes, tools, listeners, presets, effects, provided, intervals }
}

/** Settle the microtask-only work `apply()` starts (preset registrations). */
const settle = () => new Promise((resolve) => setImmediate(resolve))

const sessionListeners = (host) => host.listeners.filter((entry) => entry.name === 'session/event')

const toolNames = (host) => sorted(host.tools.map((tool) => tool.name))

const presetIds = (host) => sorted(host.presets.map((preset) => preset.id))

const fetchPaths = (host) => sorted(host.fetchRoutes.map((route) => route.path))

/**
 * Invoke one registered dev route with a synthetic Node request/response pair.
 * The health handler is synchronous, so the captured response is enough.
 */
function callRoute(route, { method = 'GET', url = route.path, remoteAddress = '127.0.0.1', host = '127.0.0.1' } = {}) {
  const response = {
    status: 0,
    headers: {},
    body: null,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value
    },
    writeHead(status, headers) {
      this.status = status
      Object.assign(this.headers, headers)
    },
    end(body) {
      this.body = body
    },
  }
  route.handler({
    socket: { remoteAddress },
    headers: host === null ? {} : { host },
    method,
    url,
    resume() {},
  }, response)
  return { ...response, json: response.body === null || response.body === '' ? null : JSON.parse(response.body) }
}

async function disposeAll(host) {
  for (const { disposer } of host.effects) {
    let value = disposer
    if (value !== null && typeof value === 'object' && typeof value.then === 'function') value = await value
    if (typeof value === 'function') await value()
  }
}

test('Config defaults enableDevRoutes to false', () => {
  assert.equal(Config({}).enableDevRoutes, false)
})

test('Config defaults the plan superAgent switch to off', () => {
  assert.equal(Config({}).superAgent, false)
  assert.equal(CONFIG_DEFAULTS.superAgent, false)
  assert.equal(normalizeConfig({}).superAgent, false)
})

test('Config defaults pin the M10 isolation and reviewer settings', () => {
  const normalized = normalizeConfig({})
  assert.deepEqual(normalized.isolation, { provider: 'clone' })
  assert.deepEqual(normalized.reviewer, { reclaim: 'after-verdict' })
  assert.equal(BUSINESS_TOOL_ORDER.length, 34)
  assert.equal(LEGACY_TOOL_ORDER.length, 29)
})

test('CONFIG_DEFAULTS is the one defaults table behind both readers', () => {
  assert.equal(Object.isFrozen(CONFIG_DEFAULTS), true, 'the shared table must not be mutable')
  for (const nested of ['routing', 'isolation', 'reviewer']) {
    assert.equal(Object.isFrozen(CONFIG_DEFAULTS[nested]), true, `${nested} defaults must not be mutable`)
  }
  // The schema and the normalizer fill the same values, field for field.
  assert.deepEqual(Config({}), normalizeConfig({}))
  assert.deepEqual(normalizeConfig({}), { ...CONFIG_DEFAULTS })
  assert.deepEqual(Config({}), { ...CONFIG_DEFAULTS })
})

test('the isolation provider has one source of truth', () => {
  assert.equal(CLONE_ISOLATION_PROVIDER, 'clone')
  assert.equal(DEFAULT_ISOLATION_PROVIDER, CLONE_ISOLATION_PROVIDER)
  assert.equal(CONFIG_DEFAULTS.isolation.provider, CLONE_ISOLATION_PROVIDER)
})

test('apply refuses an unsupported reviewer reclaim value at startup', () => {
  const host = fakeHost()
  assert.throws(
    () => apply(host.ctx, { ...config(false), reviewer: { reclaim: 'immediate' } }),
    /reviewer\.reclaim must be 'after-verdict'/,
  )
  // The guard runs before any registration: nothing is half-mounted.
  assert.deepEqual(host.tools, [])
  assert.deepEqual(host.presets, [])
  assert.deepEqual(host.effects, [])
})

test('the business surface registers the twenty-nine legacy tools in the documented order', async () => {
  const host = fakeHost()
  apply(host.ctx, config(false))
  await settle()

  assert.deepEqual(host.tools.map((tool) => tool.name), LEGACY_TOOL_ORDER)
  assert.deepEqual(toolNames(host), LEGACY_TOOLS)
})

test('cowork_handoff accepts exactly blocked and done (KI-25)', async () => {
  const host = fakeHost()
  apply(host.ctx, config(false))
  await settle()

  const handoff = host.tools.find((tool) => tool.name === 'cowork_handoff')
  assert.ok(handoff, 'cowork_handoff must be registered')
  assert.deepEqual(handoff.parameters.properties.status.enum, ['blocked', 'done'])
  assert.ok(handoff.parameters.required.includes('status'), 'status stays a required argument')
})

test('cowork_checkout_merge no longer accepts an unreviewed override (KI-25)', async () => {
  const host = fakeHost()
  apply(host.ctx, config(false))
  await settle()

  const merge = host.tools.find((tool) => tool.name === 'cowork_checkout_merge')
  assert.ok(merge, 'cowork_checkout_merge must be registered')
  assert.deepEqual(Object.keys(merge.parameters.properties).sort(), ['message', 'threadId', 'workItemId'])
  assert.equal('allowUnreviewed' in merge.parameters.properties, false)
  assert.equal('overrideReason' in merge.parameters.properties, false)
})

test('enableDevRoutes=false keeps the business surface and registers no dev surface', async () => {
  const host = fakeHost()
  apply(host.ctx, config(false))
  await settle()

  // No dev route at all; the panel API still registers its own ten.
  assert.deepEqual(host.routes, [])
  assert.deepEqual(fetchPaths(host), sorted(PANEL_PATHS))

  // Exactly the twenty-nine legacy business tools: the retired probe tool is absent.
  assert.deepEqual(toolNames(host), LEGACY_TOOLS)

  // The business topic lifecycle listener and the memory prompt's
  // agent/created listener are attached; no dev feed exists.
  assert.equal(sessionListeners(host).length, 2)
  assert.equal(host.listeners.filter((entry) => entry.name === 'agent/created').length, 1)

  // Only the three business presets; the retired probe preset is absent.
  assert.deepEqual(presetIds(host), sorted(BUSINESS_PRESETS))

  // No dev-owned effect was registered either, so nothing can survive dispose.
  const devLabels = host.effects
    .map((entry) => entry.label)
    .filter((label) => /probe|e2e|session event feed/i.test(label))
  assert.deepEqual(devLabels, [])
})

test('the remote roster hides topic/reviewer while registration stays complete', async () => {
  const host = fakeHost()
  apply(host.ctx, config(false))
  await settle()

  assert.deepEqual(presetIds(host), sorted(BUSINESS_PRESETS))
  assert.deepEqual(
    sorted((await host.ctx.agentPresets.list()).map((preset) => preset.id)),
    sorted(BUSINESS_PRESETS),
  )
  assert.deepEqual(
    (await host.ctx.agentPresets.remoteExportList()).presets.map((preset) => preset.id),
    ['cowork-master'],
  )

  await disposeAll(host)
  assert.deepEqual(
    sorted((await host.ctx.agentPresets.remoteExportList()).presets.map((preset) => preset.id)),
    sorted(BUSINESS_PRESETS),
  )
})

test('enableDevRoutes=true adds only the loopback health route', async () => {
  const host = fakeHost()
  apply(host.ctx, config(true))
  await settle()

  // Exactly one loopback-only route with the exact-match shape.
  assert.deepEqual(sorted(host.routes.map((route) => route.path)), DEV_ROUTES)
  assert.equal(host.routes.every((route) => route.kind === 'exact'), true)
  assert.equal(host.routes.every((route) => typeof route.handler === 'function'), true)

  // Panel API, business tools, and business presets are untouched by the gate:
  // the retired M0 probe tool and preset stay gone.
  assert.deepEqual(fetchPaths(host), sorted(PANEL_PATHS))
  assert.deepEqual(toolNames(host), LEGACY_TOOLS)
  assert.deepEqual(presetIds(host), sorted(BUSINESS_PRESETS))
  assert.equal(host.tools.some((tool) => tool.name === 'cowork_probe'), false)
  assert.equal(host.presets.some((preset) => preset.id === 'cowork-probe'), false)

  // The business topic lifecycle listener; the retired dev feed is gone.
  assert.equal(sessionListeners(host).length, 2)
  assert.equal(host.listeners.filter((entry) => entry.name === 'agent/created').length, 1)

  // Every dev route is a fiber-owned effect with a label a later diagnostic
  // can recognise.
  const labels = host.effects.map((entry) => entry.label)
  for (const path of DEV_ROUTES) {
    assert.equal(labels.includes(`dsh-cowork: route ${path}`), true, `missing effect for ${path}`)
  }
  assert.deepEqual(labels.filter((label) => /M12|e2e|session event feed/i.test(label)), [])
})

test('the dev health route reports the canonical repoPath and keeps the loopback gate (P0-F1)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-cowork-gate-'))
  try {
    const real = join(root, 'repo')
    mkdirSync(real)
    const link = join(root, 'link')
    symlinkSync(real, link)

    const host = fakeHost()
    apply(host.ctx, { ...config(true), repoPath: link })

    const health = host.routes.find((route) => route.path === '/dsh-cowork/probe/health')
    assert.ok(health, 'the health route must be registered in dev mode')

    const ok = callRoute(health)
    assert.equal(ok.status, 200)
    assert.deepEqual(Object.keys(ok.json).sort(), ['host', 'ok', 'plugin', 'repoPath', 'version'])
    assert.equal(ok.json.ok, true)
    assert.equal(ok.json.plugin, packageJson.name)
    assert.equal(ok.json.version, packageJson.version)
    assert.equal(ok.json.repoPath, realpathSync(real))
    assert.notEqual(ok.json.repoPath, link)

    // The loopback-only admission and the method guard still run.
    assert.equal(callRoute(health, { remoteAddress: '10.0.0.2' }).status, 403)
    assert.equal(callRoute(health, { host: 'example.com' }).status, 403)
    assert.equal(callRoute(health, { method: 'POST' }).status, 405)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the retired M0 probe run and status routes are not registered', async () => {
  const host = fakeHost()
  apply(host.ctx, config(true))
  await settle()

  for (const path of ['/dsh-cowork/probe/run', '/dsh-cowork/probe/status']) {
    assert.equal(host.routes.some((route) => route.path === path), false, `${path} must be retired`)
  }
})

test('the dev panel probe matches a query-string path to the bare registered route (F1)', () => {
  // The host registers the panel routes under the bare path; the probe calls
  // overview with `?sessionId=…`, so a raw Map lookup missed it in t6.
  const routes = new Map([[OVERVIEW_PATH, { path: OVERVIEW_PATH }]])
  const probePath = `${OVERVIEW_PATH}?sessionId=session-1`

  assert.equal(panelRoutePathname(probePath), OVERVIEW_PATH)
  assert.equal(routes.get(panelRoutePathname(probePath)), routes.get(OVERVIEW_PATH))
  assert.equal(panelRoutePathname(OVERVIEW_PATH), OVERVIEW_PATH)
  assert.equal(routes.get(panelRoutePathname('/api/cowork.unknown')), undefined)
  assert.equal(routes.get(panelRoutePathname(`${OVERVIEW_PATH}?sessionId=`)), routes.get(OVERVIEW_PATH))

  // The Request still carries the query string and the same-origin headers.
  const request = panelProbeRequest(probePath)
  assert.equal(new URL(request.url).searchParams.get('sessionId'), 'session-1')
  assert.equal(request.headers.get('host'), '127.0.0.1')
  assert.equal(request.headers.get('origin'), 'http://127.0.0.1')
})

test('the entry stays a re-export barrel and the assembly stays under 30 KiB', () => {
  const entry = new URL('../../src/index.ts', import.meta.url)
  const assembly = new URL('../../src/app/apply.ts', import.meta.url)
  const entryBytes = statSync(entry).size
  const bytes = statSync(assembly).size
  console.log(`# src/index.ts: ${entryBytes} B; src/app/apply.ts: ${bytes} B / ${INDEX_BUDGET_BYTES} B`)
  assert.ok(bytes <= INDEX_BUDGET_BYTES, `src/app/apply.ts is ${bytes} B, over the ${INDEX_BUDGET_BYTES} B assembly budget`)
  assert.ok(entryBytes < 4096, `src/index.ts is ${entryBytes} B; the entry must stay a re-export barrel`)

  const entrySource = readFileSync(entry, 'utf8')
  assert.match(entrySource, /from '\.\/app\/apply\.js'/, 'the entry must re-export the assembly')

  const source = readFileSync(assembly, 'utf8')
  // The moved concerns live in their own modules and are imported, not restated.
  assert.match(source, /from '\.\/config\.js'/, 'the assembly must import src/app/config.ts')
  assert.match(source, /from '\.\/dev-surfaces\.js'/, 'the assembly must import src/app/dev-surfaces.ts')
  for (const moved of [/z\.object\(/, /cowork_probe/, /probe\/run/, /M12E2ERunner/]) {
    assert.equal(moved.test(source), false, `the assembly must not restate ${moved}`)
  }
})

test('disposing the plugin releases the dev session listeners', async () => {
  const host = fakeHost()
  apply(host.ctx, config(true))
  await settle()
  assert.equal(sessionListeners(host).length, 2)

  await disposeAll(host)

  assert.equal(sessionListeners(host).length, 0)
  // The memory prompt's agent/created listener is released too, so a hot
  // reload leaves no stale provider behind.
  assert.equal(host.listeners.length, 0)
})

test('superAgent off registers no plan runtime listener, timer, tool or route', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-cowork-super-off-'))
  try {
    const host = fakeHost()
    apply(host.ctx, { ...config(false), repoPath: root })
    await settle()
    assert.equal(host.provided.has('coworkPlanRuntime'), false)
    assert.equal(host.intervals.length, 0)
    assert.equal(sessionListeners(host).length, 2)
    assert.equal(host.effects.some((entry) => entry.label === 'dsh-cowork: plan runtime'), false)
    assert.deepEqual(toolNames(host), LEGACY_TOOLS)
    assert.deepEqual(fetchPaths(host), sorted(PANEL_PATHS))
    assert.deepEqual(host.routes, [])
    await disposeAll(host)
    assert.equal(host.listeners.length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('superAgent on mounts the plan runtime as an owned effect and disposal leaves nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-cowork-super-on-'))
  try {
    const host = fakeHost()
    apply(host.ctx, { ...config(false, true), repoPath: root })
    const runtimeEffect = host.effects.find((entry) => entry.label === 'dsh-cowork: plan runtime')
    assert.ok(runtimeEffect, 'the plan runtime effect must be registered')
    await runtimeEffect.disposer
    assert.equal(host.provided.has('coworkPlanRuntime'), true)
    assert.equal(sessionListeners(host).length, 3)
    assert.equal(host.intervals.length, 1)
    assert.equal(host.intervals[0].delayMs, 60_000)
    assert.equal(host.intervals[0].stopped, false)
    assert.deepEqual(toolNames(host), sorted(BUSINESS_TOOLS))
    assert.deepEqual(fetchPaths(host), sorted(PANEL_PATHS))
    assert.deepEqual(host.routes.map((route) => [route.kind, route.path]), [['prefix', '/api/cowork']])
    assert.equal(typeof host.routes[0].handler, 'function')
    assert.deepEqual(presetIds(host), sorted(BUSINESS_PRESETS))
    for (const id of ['cowork-master', 'cowork-topic']) {
      const persona = personaOf(host, id).toLowerCase()
      assert.ok(PLAN_TOOL_PROMISES.some((phrase) => persona.includes(phrase)), `${id} advertises the mounted plan tools`)
    }

    await disposeAll(host)
    assert.equal(host.provided.has('coworkPlanRuntime'), false)
    assert.equal(host.intervals[0].stopped, true)
    assert.equal(host.listeners.length, 0)
    assert.deepEqual(host.routes, [], 'disposing the fiber releases the plan panel route')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('superAgent on without a host interval warns and keeps the legacy surface', async () => {
  const host = fakeHost({ noTimer: true })
  const warnings = []
  host.ctx.logger.warn = (message) => warnings.push(message)
  apply(host.ctx, { ...config(false, true), repoPath: '/tmp/dsh-cowork-no-timer' })
  await settle()
  assert.match(warnings[0], /host exposes no interval timer/)
  assert.equal(host.provided.has('coworkPlanRuntime'), false)
  assert.equal(host.effects.some((entry) => entry.label === 'dsh-cowork: plan runtime'), false)
  assert.equal(host.intervals.length, 0)
  assert.equal(sessionListeners(host).length, 2)
  assert.deepEqual(host.routes, [], 'no runtime service means no panel route')
  assert.deepEqual(toolNames(host), LEGACY_TOOLS)
  for (const id of ['cowork-master', 'cowork-topic']) {
    const persona = personaOf(host, id).toLowerCase()
    for (const phrase of PLAN_TOOL_PROMISES) {
      assert.equal(persona.includes(phrase), false, `${id} promises "${phrase}" without the plan tools`)
    }
  }
})
