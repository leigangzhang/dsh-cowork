// fallow-ignore-file unused-file
/**
 * Minimal host shim for the built client bundle (test-only).
 *
 * The production host calls `window.__ModuleLoader__.load({ id, factory })`,
 * supplies `react` and `react-dom` from its module table, then calls the
 * bundle's `inject`/`apply` with a Cordis context. This module reproduces just
 * enough of that contract for the visual fixture: a slot registry that records
 * `sidebar.right.pane.tab` and its title, and an optional-service injection
 * that reports every service as absent. Nothing here imports product modules
 * except the tab id constant, so the bundle's own registrations are what the
 * shell renders.
 */
import type { ComponentType } from 'react'

/** The shape the client bundle exports after `apply`. */
export interface PluginModule {
  apply(ctx: unknown): void
}

/** The tab body and title the bundle registered. */
export interface PluginTab {
  readonly body: ComponentType<{ readonly sessionId: string }>
  readonly title: ComponentType
}

/** One slot registration; `key` and `id` are the two identity fields the bundle uses. */
interface SlotOptions {
  readonly name: string
  readonly key?: string
  readonly id?: string
}

/** Bundle registry entry: the identity the harness looks up later. */
type SlotComponent = ComponentType<never>

/** Registry the fake `ctx.slots` writes into. */
class SlotRegistry {
  private readonly entries = new Map<string, SlotComponent>()

  register(options: SlotOptions, component: SlotComponent): () => void {
    const identity = slotIdentity(options.name, options.key ?? options.id)
    this.entries.set(identity, component)
    return () => {
      this.entries.delete(identity)
    }
  }

  inject(_name: string, callback: () => unknown): unknown {
    // Cordis runs the injection callback when the slot service is available;
    // the fixture has one registry, so the callback runs immediately.
    return callback()
  }

  get(name: string, key?: string): SlotComponent | undefined {
    return this.entries.get(slotIdentity(name, key))
  }
}

/** Stable map key for one slot registration. */
function slotIdentity(name: string, key: string | undefined): string {
  return `${name}:${key ?? ''}`
}

/** The fake context the bundle's `apply` receives. */
function createHostContext(registry: SlotRegistry): unknown {
  return {
    slots: registry,
    logger: { info() {}, warn() {} },
    // Optional services (`sidebarRight`, `uiWorkspace`, `sessions`,
    // `sessionNotices`) are all absent, exactly like a host that has not
    // shipped them; the panel degrades instead of failing.
    inject(_names: readonly string[], callback: (scope: Record<string, unknown>) => unknown): unknown {
      return callback({})
    },
    get(): undefined {
      return undefined
    },
  }
}

/** The module table the bundle's external requires resolve against. */
export interface BundleModules {
  readonly react: unknown
  readonly jsxRuntime: unknown
  readonly reactDom: unknown
  readonly reactDomClient: unknown
}

/** Load `/client.js` through the module-loader contract and return its exports. */
export function loadClientBundle(modules: BundleModules): Promise<PluginModule> {
  return new Promise((resolve, reject) => {
    window.__visualModules = {
      react: modules.react,
      'react/jsx-runtime': modules.jsxRuntime,
      'react-dom': modules.reactDom,
      'react-dom/client': modules.reactDomClient,
    }
    window.__ModuleLoader__ = {
      load(entry) {
        if (entry.chunk !== undefined) {
          // A lazily loaded chunk: the host only stores its factory; the
          // `require.async` shim materializes it once the script has run.
          chunkFactories.set(entry.chunk, entry)
          return
        }
        try {
          window.__visualPlugin = entry.factory(bundleRequire) as PluginModule
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      },
    }
    const script = document.createElement('script')
    script.src = '/client.js'
    script.onload = () => {
      const plugin = window.__visualPlugin
      if (plugin === undefined) {
        reject(new Error('/client.js loaded without registering a plugin'))
        return
      }
      resolve(plugin)
    }
    script.onerror = () => reject(new Error('failed to load /client.js'))
    document.head.appendChild(script)
  })
}

/** Resolve one external require from the bundle's module table. */
function requireBundleModule(name: string): unknown {
  const modules = window.__visualModules ?? {}
  if (name in modules) return modules[name]
  // `markdown-it` probes `require('util').types` behind a guard; Playwright
  // reports it as required because the bundle contains the call site.
  if (name === 'util') return { types: {} }
  throw new Error(`the client bundle requires an unsupported module: ${name}`)
}

/** One registered chunk factory, keyed by its `chunk` file name. */
interface ChunkEntry {
  readonly id: string
  readonly chunk: string
  readonly factory: (require: BundleRequire) => unknown
}

/** The `require` the bundle closure receives, with the host's `async` chunk loader. */
interface BundleRequire {
  (name: string): unknown
  async(spec: string): Promise<unknown>
}

/** Chunk factories registered by the current page, and the scripts loaded so far. */
const chunkFactories = new Map<string, ChunkEntry>()
const chunkScripts = new Map<string, Promise<void>>()

/** Load one chunk script once (a repeated request resolves after the same load). */
function loadChunkScript(name: string): Promise<void> {
  const existing = chunkScripts.get(name)
  if (existing !== undefined) return existing
  const loading = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = `/${name}`
    script.onload = () => resolve()
    script.onerror = () => reject(new Error(`failed to load /${name}`))
    document.head.appendChild(script)
  })
  chunkScripts.set(name, loading)
  return loading
}

/** Materialize one registered chunk factory into its exported module. */
function materializeChunk(name: string): unknown {
  const entry = chunkFactories.get(name)
  if (entry === undefined) throw new Error(`the chunk script /${name} did not register a factory`)
  return entry.factory(bundleRequire)
}

/** `require.async('./client.<name>.js')`: load the sibling script and return its exports. */
function loadChunk(spec: string): Promise<unknown> {
  const name = spec.replace(/^\.\//u, '')
  return loadChunkScript(name).then(() => materializeChunk(name))
}

/** The bundle closure's require: sync module-table lookup plus the lazy chunk loader. */
const bundleRequire = Object.assign(
  (name: string): unknown => requireBundleModule(name),
  { async: loadChunk },
) as BundleRequire

/** Apply the bundle and return the tab it registered. */
export function applyPlugin(plugin: PluginModule, tabId: string): PluginTab {
  const registry = new SlotRegistry()
  plugin.apply(createHostContext(registry))
  const body = registry.get('sidebar.right.pane.tab', tabId)
  const title = registry.get('sidebar.right.pane.tab.title', tabId)
  if (body === undefined || title === undefined) {
    throw new Error(`the client bundle did not register the ${tabId} tab body/title`)
  }
  return { body: body as PluginTab['body'], title: title as PluginTab['title'] }
}

declare global {
  interface Window {
    __visualModules?: Record<string, unknown>
    __ModuleLoader?: {
      load(entry: {
        id: string
        chunk?: string
        factory: (require: BundleRequire) => unknown
      }): void
    }
    __visualPlugin?: PluginModule
  }
}
