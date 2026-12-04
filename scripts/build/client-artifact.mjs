/**
 * Check a built client bundle against the host's module-loader contract.
 *
 * The host evaluates one plugin closure through
 * `window.__ModuleLoader__.load({ id, factory })` and reads `factory(require)`.
 * A minified bundle no longer exposes the entry export map under stable source
 * names, so the contract is checked by running the artifact in a simulated
 * loader rather than by matching generated identifiers.
 *
 * The factory initializes the whole client graph when it runs, and the bundled
 * browser libraries read a small set of globals during that initialization.
 * The simulation supplies inert values for exactly those globals. It never
 * renders, so a missing export, a second closure, or an unknown external
 * require still fails the check; it only makes the browser-only initialization
 * side effects harmless.
 */
import { createRequire } from 'node:module'
import vm from 'node:vm'

/** The loader id the host registers the plugin under; `package.json` names the package. */
export const CLIENT_MODULE_ID = 'dsh-project-cowork'

/** Slot names the host's static precheck expects the entry to touch. */
export const CLIENT_SLOT_NAMES = Object.freeze(['sidebar.right.pane.tab', 'sidebar.footer.action'])

/** External modules the host's module table promises; the bundle may require only these. */
const EXTERNAL_MODULES = new Set(['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'])

/** External requires the artifact must keep, whatever runtime path initialization takes. */
const REQUIRED_EXTERNALS = ['react', 'react/jsx-runtime', 'react-dom']

/** A hung or runaway factory must fail the build instead of blocking it. */
const LOAD_TIMEOUT_MS = 30_000

const requireFromRepository = createRequire(import.meta.url)

/**
 * Inert DOM surface touched while the bundled browser libraries initialize.
 *
 * Values are deliberately inert: the entry only defines components and slot
 * registrations at load time, so no behavior depends on them. Adding a global
 * here is a reviewed change to what the simulated host provides.
 */
function createBrowserGlobals() {
  const noop = () => {}
  const context2d = { filter: 'none' }
  const element = () => ({
    style: {},
    dataset: {},
    classList: { add: noop, remove: noop },
    appendChild: noop,
    removeChild: noop,
    setAttribute: noop,
    getAttribute: () => null,
    addEventListener: noop,
    removeEventListener: noop,
    querySelector: () => null,
    querySelectorAll: () => [],
    getContext: () => context2d,
    toDataURL: () => 'data:,',
  })
  const document = {
    createElement: element,
    createElementNS: element,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: noop,
    removeEventListener: noop,
    documentElement: { style: {} },
    head: element(),
    body: element(),
    fonts: { add: noop },
    visibilityState: 'visible',
  }
  const window = {
    location: { origin: 'http://localhost' },
    navigator: { userAgent: 'node' },
    document,
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: noop,
    addEventListener: noop,
    removeEventListener: noop,
  }
  return {
    console,
    window,
    self: window,
    document,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    location: window.location,
    navigator: window.navigator,
    devicePixelRatio: window.devicePixelRatio,
    matchMedia: window.matchMedia,
    getComputedStyle: window.getComputedStyle,
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: window.cancelAnimationFrame,
    addEventListener: noop,
    removeEventListener: noop,
    Element: class {
      append() {}
      replaceChildren() {}
    },
    DOMException,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
  }
}

/** @returns {(specifier: string) => unknown} The external require handed to the factory. */
function createExternalRequire() {
  return (specifier) => {
    if (!EXTERNAL_MODULES.has(specifier)) {
      throw new Error(`external require("${specifier}") is not provided by the simulated host module table`)
    }
    return requireFromRepository(specifier)
  }
}

/** @param {object} registration The `{ id, factory }` object the bundle passed to the loader. */
function assertRegistration(registration) {
  if (typeof registration?.id !== 'string' || registration.id !== CLIENT_MODULE_ID) {
    throw new Error(`loader registered id ${JSON.stringify(registration?.id)}, expected ${JSON.stringify(CLIENT_MODULE_ID)}`)
  }
  if (typeof registration.factory !== 'function') {
    throw new Error(`loader registered id ${JSON.stringify(registration.id)} without a factory function`)
  }
}

/** @param {unknown} entry The value the factory returned. */
function assertEntryExports(entry) {
  if (entry === null || typeof entry !== 'object') {
    throw new Error('factory returned no entry export object')
  }
  if (!Array.isArray(entry.inject) || !entry.inject.includes('slots')) {
    throw new Error('entry export `inject` does not include the "slots" service')
  }
  if (typeof entry.apply !== 'function') {
    throw new Error('entry export `apply` is missing')
  }
}

/**
 * Load a built bundle through a simulated host loader and assert the entry contract.
 *
 * @param {string} source The bundle text written by the client build.
 * @returns {Record<string, unknown>} The entry exports, for callers that want to
 *   assert more than the loader contract.
 * @throws {Error} When the loader shape, entry exports, slot names, or external
 *   requires break the host contract.
 */
export function loadClientArtifact(source) {
  if (/require\(["']node:/.test(source)) {
    throw new Error('bundle requires a node: built-in; the browser closure cannot use host modules')
  }
  for (const specifier of REQUIRED_EXTERNALS) {
    if (!source.includes(`require("${specifier}")`) && !source.includes(`require('${specifier}')`)) {
      throw new Error(`bundle does not keep require("${specifier}") external for the host module table`)
    }
  }

  const registrations = []
  let entry
  const externalRequire = createExternalRequire()
  const sandbox = createBrowserGlobals()
  sandbox.window.__ModuleLoader__ = {
    load(registration) {
      registrations.push(registration)
      assertRegistration(registration)
      // Run the factory inside the VM so LOAD_TIMEOUT_MS covers initialization.
      entry = registration.factory(externalRequire)
    },
  }

  try {
    vm.runInNewContext(source, sandbox, { filename: 'client-bundle.js', timeout: LOAD_TIMEOUT_MS })
  } catch (error) {
    throw new Error(`bundle failed to load in the simulated host: ${error instanceof Error ? error.message : String(error)}`)
  }

  if (registrations.length !== 1) {
    throw new Error(`loader registered ${registrations.length} closures, expected exactly one`)
  }
  assertEntryExports(entry)
  for (const slotName of CLIENT_SLOT_NAMES) {
    if (!source.includes(slotName)) throw new Error(`bundle does not contain slot name ${JSON.stringify(slotName)}`)
  }
  return entry
}
