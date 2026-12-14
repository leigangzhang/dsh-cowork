/**
 * Runtime loading of package-local client chunks (V0.7 §4.8 方案 A').
 *
 * The host executes the main bundle as a classic script inside a CJS closure
 * factory and passes the module-table `require` into that factory. Its
 * `require.async('./client.<name>.js')` loads one sibling chunk through the
 * host's `<plugin>/client.<name>.js` URL, registers the chunk factory and
 * returns its materialized exports. Heavy engines (Excalidraw, CodeMirror,
 * Pele) live in those chunks and never enter the first-screen bundle.
 *
 * The function is injected through the closure's free `require` identifier
 * rather than a module import: the host loader owns that binding, and a test
 * can supply a fake loader on `globalThis.require`. A missing loader is a
 * failed chunk, not a synchronous throw, so a viewer can render the failure
 * next to its loading state.
 */

/** The slice of the host `require` this module calls. */
export interface ChunkRequire {
  readonly async?: (spec: string) => Promise<unknown>
}

/** One chunk load: the materialized exports or the Chinese failure line. */
export type ChunkLoad<T> =
  | { readonly ok: true; readonly module: T }
  | { readonly ok: false; readonly message: string }

/** Shown while the chunk script is still loading. */
export const CLIENT_CHUNK_LOADING = '正在加载组件…'

declare const require: ChunkRequire | undefined

/** The host closure's `require`, or undefined in a plain Node test process. */
function runtimeRequire(): ChunkRequire | undefined {
  // Tests inject a fake loader on globalThis; the host passes its own table
  // through the closure's free `require` binding, which is preferred when the
  // global name is absent.
  const injected = (globalThis as { readonly require?: ChunkRequire }).require
  if (injected !== undefined && injected !== null) return injected
  return typeof require === 'function' ? require : undefined
}

/**
 * Load one named chunk built as `lib/client.<name>.js`.
 *
 * @param name - Chunk name between `client.` and `.js`.
 * @returns The chunk's exports, or the failure copy a viewer can show.
 */
export async function loadClientChunk<T>(name: string): Promise<ChunkLoad<T>> {
  const loader = runtimeRequire()
  if (loader === undefined || typeof loader.async !== 'function') {
    return { ok: false, message: `加载失败：宿主不支持按需加载（${name}）` }
  }
  try {
    const loaded = await loader.async(`./client.${name}.js`)
    if (typeof loaded !== 'object' || loaded === null) {
      return { ok: false, message: `加载失败：${name} 组件没有导出` }
    }
    return { ok: true, module: loaded as T }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, message: `加载失败：${detail}` }
  }
}
