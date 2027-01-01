#!/usr/bin/env node
/**
 * Build the browser half into `lib/client.js` plus lazily loaded chunks
 * (`lib/client.<name>.js`, §4.8 方案 A').
 *
 * The host's client module loader (`window.__ModuleLoader__`) expects one
 * pre-bundled CJS closure per plugin, with `react` / `react/jsx-runtime` left to
 * the host's module table. A package-local chunk is the same closure shape with
 * a `chunk: "client.<name>.js"` registration; the host loads it through
 * `require.async('./client.<name>.js')` and materializes its exports. The
 * esbuild binary comes from this repository's devDependencies, so the build is
 * reproducible without a DSH source checkout.
 *
 * Heavy engines (Excalidraw, CodeMirror, Pele) are separate chunks so the
 * first-screen `lib/client.js` stays under the 4 MB guard. Every chunk keeps
 * `react` external to share the host singleton and never becomes an ESM entry.
 *
 * Source maps are development/measurement-only. Release builds omit them so the
 * packed artifact stays small; set DSH_COWORK_SOURCEMAP=1 to emit the maps.
 *
 * The output must not depend on the checkout directory: esbuild normally
 * resolves a symlinked `node_modules` to its real path and writes that path into
 * each module annotation, which changes `artifactSha256` between checkouts of
 * one commit (KI-96). `--preserve-symlinks` keeps the annotation inside the
 * checkout, and every bundle (plus its map) is rejected if a checkout path
 * still leaks through.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildDeadline, checkDeadline, deadlineValue, remainingTime } from '../lib/build-record.mjs'
import { checkoutPathProblems, sourceMapPathProblems } from './checkout-paths.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const ESBUILD_BIN = join(ROOT, 'node_modules', 'esbuild', 'bin', 'esbuild')
const PACKAGE_NAME = 'dsh-project-cowork'

/** First-screen bundle ceiling (4 MiB, PLAN §4.8 / D10). */
export const CLIENT_BUNDLE_LIMIT_BYTES = 4 * 1024 * 1024

/**
 * Heavy libraries moved out of the first-screen bundle.
 *
 * Each entry is compiled from an inline module through esbuild's stdin path so
 * the build inputs stay in this file and no generated TypeScript lands in
 * `src/` (where every module would need a coverage owner). The chunk name is
 * the part between `client.` and `.js`.
 */
export const CLIENT_CHUNKS = Object.freeze([
  {
    name: 'excalidraw',
    source: [
      "export { Excalidraw, serializeAsJSON } from '@excalidraw/excalidraw'",
      "export { default as cssText } from '@excalidraw/excalidraw/index.css'",
      '',
    ].join('\n'),
  },
  {
    name: 'codemirror',
    source: [
      "export { Compartment, EditorState, StateField, Transaction } from '@codemirror/state'",
      "export { EditorView, Decoration, keymap, lineNumbers } from '@codemirror/view'",
      "export { defaultKeymap, history, historyKeymap } from '@codemirror/commands'",
      "export { bracketMatching, defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language'",
      "export { html } from '@codemirror/lang-html'",
      "export { markdown } from '@codemirror/lang-markdown'",
      '',
    ].join('\n'),
  },
  {
    name: 'pele',
    source: [
      "export { PeleError, render } from 'pele'",
      '',
    ].join('\n'),
  },
])

/** Why a first-screen bundle size violates the 4 MiB ceiling; empty when it fits. */
export function clientBundleSizeProblems(size, limit = CLIENT_BUNDLE_LIMIT_BYTES) {
  if (!Number.isFinite(size) || size < 0) return [`lib/client.js size ${String(size)} is not a byte count`]
  if (size <= limit) return []
  return [`lib/client.js is ${(size / 1024 / 1024).toFixed(1)} MiB, over ${(limit / 1024 / 1024).toFixed(1)} MiB`]
}

/** The loader banner for the main bundle or one package-local chunk. */
function bannerFor(chunkName) {
  const chunkField = chunkName === undefined ? '' : `, chunk: ${JSON.stringify(`client.${chunkName}.js`)}`
  return `window.__ModuleLoader__.load({ id: ${JSON.stringify(PACKAGE_NAME)}${chunkField}, factory: (require) => { var module = { exports: {} }; var exports = module.exports;`
}

const FOOTER = '\n    return module.exports;\n  }\n});'

/** esbuild flags shared by the main bundle and every chunk. */
function sharedClientArgs({ root, sourcemap, preserveSymlinks, minify }) {
  const args = [
    '--bundle',
    '--format=cjs',
    '--platform=browser',
    '--target=es2022',
    '--jsx=automatic',
    '--charset=utf8',
    '--legal-comments=none',
    // Excalidraw's stylesheet is mounted as one <style> tag; the host loads a
    // single CJS closure and never requests a sibling CSS file.
    '--loader:.css=text',
    // Excalidraw publishes the same entry under development/production
    // conditions; its CSS export has no `default`, so the build must ask for
    // the production condition explicitly.
    '--conditions=production',
    '--define:process.env.NODE_ENV="production"',
    '--external:react',
    '--external:react/jsx-runtime',
    '--external:react-dom',
    '--external:react-dom/client',
    '--external:@deepseek-ai/*',
    '--log-level=warning',
  ]
  if (preserveSymlinks) args.push('--preserve-symlinks')
  if (sourcemap) args.push('--sourcemap')
  if (minify) args.push('--minify')
  return args
}

/**
 * esbuild arguments for one client bundle.
 *
 * `--preserve-symlinks` is the fix for KI-96: without it, a checkout whose
 * `node_modules` is a symlink gets module annotations such as
 * `../shared/node_modules/pkg/index.js`, so the same commit builds a different
 * `lib/client.js` (and `artifactSha256`) at every path.
 *
 * @param {object} [options]
 * @param {string} [options.root] Checkout root.
 * @param {string} [options.outfile] Bundle destination.
 * @param {boolean} [options.sourcemap] Emit a source map.
 * @param {boolean} [options.minify] Minify the main bundle; the coverage
 *   measurement build disables it so V8 ranges map back to every source line.
 * @param {boolean} [options.preserveSymlinks] Keep symlinked module paths lexical.
 * @returns {string[]} esbuild arguments.
 */
export function clientBuildArgs({
  root = ROOT,
  outfile = join(root, 'lib', 'client.js'),
  sourcemap = process.env.DSH_COWORK_SOURCEMAP === '1',
  minify = process.env.DSH_COWORK_COVERAGE !== '1',
  preserveSymlinks = true,
} = {}) {
  return [
    join(root, 'src', 'client', 'index.tsx'),
    ...sharedClientArgs({ root, sourcemap, preserveSymlinks, minify }),
    `--outfile=${outfile}`,
    `--banner:js=${bannerFor(undefined)}`,
    `--footer:js=${FOOTER}`,
  ]
}

/**
 * esbuild arguments for one lazily loaded chunk (input arrives through stdin).
 *
 * @param {object} [options]
 * @param {string} [options.root] Checkout root.
 * @param {{name: string}} options.chunk Chunk descriptor from {@link CLIENT_CHUNKS}.
 * @param {string} [options.outfile] Chunk destination.
 * @param {boolean} [options.sourcemap] Emit a source map.
 * @param {boolean} [options.preserveSymlinks] Keep symlinked module paths lexical.
 * @returns {string[]} esbuild arguments.
 */
export function chunkBuildArgs({
  root = ROOT,
  chunk,
  outfile = join(root, 'lib', `client.${chunk.name}.js`),
  sourcemap = process.env.DSH_COWORK_SOURCEMAP === '1',
  preserveSymlinks = true,
} = {}) {
  return [
    '--loader=ts',
    `--sourcefile=client.${chunk.name}.entry.ts`,
    // Chunks stay minified even in coverage builds: only the main bundle needs
    // line-accurate source-map attribution for the browser coverage report.
    ...sharedClientArgs({ root, sourcemap, preserveSymlinks, minify: true }),
    `--outfile=${outfile}`,
    `--banner:js=${bannerFor(chunk.name)}`,
    `--footer:js=${FOOTER}`,
  ]
}

/** Check one build output and its optional source map against the path guard. */
function assertPathIndependent(outfile, root, output) {
  const problems = checkoutPathProblems(output, root)
  const mapPath = `${outfile}.map`
  if (existsSync(mapPath)) {
    problems.push(...sourceMapPathProblems(readFileSync(mapPath, 'utf8'), root, dirname(outfile)))
  }
  if (problems.length > 0) {
    throw new Error(`产物依赖检出路径，artifactSha256 会随目录变化：
${problems.join('\n')}`)
  }
}

/** Run esbuild for one bundle (file entry or stdin), checking the exit code and paths. */
function runEsbuild({ root, outfile, args, input, deadline, signal }) {
  const timeout = remainingTime(deadline, signal)
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR }
  const result = spawnSync(ESBUILD_BIN, args, input === undefined
    ? { cwd: root, env, stdio: 'inherit', timeout }
    : { cwd: root, env, input, stdio: ['pipe', 'inherit', 'inherit'], timeout })
  checkDeadline(deadline, signal)
  if (result.error !== undefined) throw new Error(`esbuild 启动失败：${result.error.message}`)
  if (result.status !== 0) throw new Error(`esbuild 退出码 ${result.status ?? 'null'}`)
  const output = readFileSync(outfile, 'utf8')
  assertPathIndependent(outfile, root, output)
  return output
}

/**
 * Bundle one client entry and reject output that depends on its checkout path.
 *
 * @param {object} [options]
 * @param {string} [options.root] Checkout root.
 * @param {string} [options.outfile] Bundle destination.
 * @param {boolean} [options.sourcemap] Emit a source map.
 * @param {boolean} [options.minify] Minify the main bundle.
 * @param {boolean} [options.preserveSymlinks] Keep symlinked module paths lexical.
 * @returns {{ output: string, outfile: string }} Bundle text and destination.
 */
export function bundleClient({
  root = ROOT,
  outfile = join(root, 'lib', 'client.js'),
  sourcemap = process.env.DSH_COWORK_SOURCEMAP === '1',
  minify = process.env.DSH_COWORK_COVERAGE !== '1',
  preserveSymlinks = true,
  deadline = buildDeadline(), signal,
} = {}) {
  if (!existsSync(ESBUILD_BIN)) throw new Error('找不到本地 esbuild；先运行 npm install')
  const entry = join(root, 'src', 'client', 'index.tsx')
  if (!existsSync(entry)) throw new Error(`找不到客户端入口 ${entry}`)
  mkdirSync(dirname(outfile), { recursive: true })
  console.log(`=== build-client: ${entry} → ${outfile} ===`)
  const output = runEsbuild({ root, outfile, deadline, signal, args: clientBuildArgs({ root, outfile, sourcemap, minify, preserveSymlinks }) })
  return { output, outfile }
}

/**
 * Bundle one lazily loaded chunk and reject a path-dependent output.
 *
 * @param {object} options
 * @param {string} [options.root] Checkout root.
 * @param {{name: string, source: string}} options.chunk Chunk descriptor.
 * @param {boolean} [options.sourcemap] Emit a source map.
 * @param {boolean} [options.preserveSymlinks] Keep symlinked module paths lexical.
 * @returns {{ output: string, outfile: string }} Chunk text and destination.
 */
export function bundleChunk({
  root = ROOT,
  chunk,
  outfile = join(root, 'lib', `client.${chunk.name}.js`),
  sourcemap = process.env.DSH_COWORK_SOURCEMAP === '1',
  preserveSymlinks = true,
  deadline = buildDeadline(), signal,
} = {}) {
  if (!existsSync(ESBUILD_BIN)) throw new Error('找不到本地 esbuild；先运行 npm install')
  mkdirSync(dirname(outfile), { recursive: true })
  console.log(`=== build-client: chunk ${chunk.name} → ${outfile} ===`)
  const output = runEsbuild({
    root,
    outfile,
    args: chunkBuildArgs({ root, chunk, outfile, sourcemap, preserveSymlinks }),
    input: chunk.source, deadline, signal,
  })
  return { output, outfile }
}

/**
 * The loader, entry-export, and slot shape the host reads before injection.
 *
 * @param {string} output Bundle text.
 * @returns {string[]} Problems; empty when the shape matches.
 */
function entryShapeProblems(output) {
  const firstLine = output.split('\n', 1)[0] ?? ''
  const problems = []
  if (!firstLine.includes(`window.__ModuleLoader__.load({ id: ${JSON.stringify(PACKAGE_NAME)}`)) {
    problems.push('首行不是 window.__ModuleLoader__.load({ id: "dsh-project-cowork" … 的加载器形态')
  }
  // Minification renames the entry binding and esbuild's export helper, so
  // match the exported property names in the export map right before the final
  // `module.exports = ...` plus the slots array.
  const exportsAt = [...output.matchAll(/module\.exports\s*=/g)].at(-1)?.index ?? -1
  const exportBlock = exportsAt === -1 ? '' : output.slice(Math.max(0, exportsAt - 1024), exportsAt)
  const exportMap = /\{[^{}]*apply:\s*\(\)\s*=>[^{}]*inject:\s*\(\)\s*=>[^{}]*\}/.exec(exportBlock)
  if (exportMap === null || !output.includes('["slots"]')) {
    problems.push('产物入口导出里找不到 inject → ["slots"] 与 apply（host 注入前会读取这两个导出）')
  }
  return problems
}

/**
 * The slot names the panel registers.
 *
 * @param {string} output Bundle text.
 * @returns {string[]} Problems; empty when both slots are present.
 */
function slotProblems(output) {
  const problems = []
  if (!/name:\s*["']sidebar\.right\.pane\.tab["']/.test(output)) problems.push('产物里找不到字面量 slot 名 sidebar.right.pane.tab')
  if (!/name:\s*["']sidebar\.footer\.action["']/.test(output)) problems.push('产物里找不到字面量 slot 名 sidebar.footer.action')
  return problems
}

/**
 * The host-shared modules that must stay external requires.
 *
 * @param {string} output Bundle text.
 * @returns {string[]} Problems; empty when no Node built-in or React copy is bundled.
 */
function externalRequireProblems(output) {
  const problems = []
  if (/require\(["']node:/.test(output)) problems.push('产物包含 require("node:*")（客户端不能使用 node 内置模块）')
  if (!output.includes('require("react")')) problems.push('react 没有被保留为外部 require("react")')
  if (!output.includes('require("react/jsx-runtime")')) problems.push('react/jsx-runtime 没有被保留为外部 require')
  return problems
}

/**
 * The loader contract the host checks before injecting the plugin.
 *
 * @param {string} output Bundle text.
 * @returns {string[]} Problems; empty when the bundle satisfies the contract.
 */
function loaderContractProblems(output) {
  return [
    ...entryShapeProblems(output),
    ...slotProblems(output),
    ...externalRequireProblems(output),
  ]
}

/** Chart/CJS chunk contract: registration shape plus no host-runtime imports. */
function chunkContractProblems(chunk, output) {
  const problems = []
  if (!output.includes(`window.__ModuleLoader__.load({ id: ${JSON.stringify(PACKAGE_NAME)}, chunk: ${JSON.stringify(`client.${chunk.name}.js`)}`)) {
    problems.push(`chunk ${chunk.name} 的首行不是带 chunk 名的加载器注册形态`)
  }
  if (/require\(["']node:/.test(output)) problems.push(`chunk ${chunk.name} 包含 require("node:*")`)
  if (output.includes('Symbol.for("react.element")')) {
    problems.push(`chunk ${chunk.name} 把 react 打进了产物（应当保留为外部 require）`)
  }
  return problems
}

/**
 * Build `lib/client.js` and the heavy-engine chunks, asserting both the path
 * and loader contracts.
 *
 * @param {object} [options]
 * @param {string} [options.root] Checkout root.
 * @param {boolean} [options.sourcemap] Emit source maps.
 * @returns {void}
 */
export function buildClient({
  root = ROOT,
  outDir = join(root, 'lib'),
  sourcemap = process.env.DSH_COWORK_SOURCEMAP === '1',
  minify = process.env.DSH_COWORK_COVERAGE !== '1',
  deadline = buildDeadline(), signal,
} = {}) {
  const outfile = join(outDir, 'client.js')
  const output = bundleClient({ root, outfile, sourcemap, minify, deadline, signal }).output
  const problems = loaderContractProblems(output)
  if (problems.length > 0) throw new Error(problems.join('\n'))
  const size = statSync(outfile).size
  const sizeProblems = minify ? clientBundleSizeProblems(size) : []
  if (sizeProblems.length > 0) throw new Error(sizeProblems.join('\n'))
  if (!sourcemap) rmSync(`${outfile}.map`, { force: true })
  console.log(`=== build-client: 完成 ${outfile} (${Math.round(size / 1024)} KB) ===`)
  for (const chunk of CLIENT_CHUNKS) {
    const built = bundleChunk({ root, chunk, sourcemap, deadline, signal, outfile: join(outDir, `client.${chunk.name}.js`) })
    const chunkProblems = chunkContractProblems(chunk, built.output)
    if (chunkProblems.length > 0) throw new Error(chunkProblems.join('\n'))
    if (!sourcemap) rmSync(`${built.outfile}.map`, { force: true })
    console.log(`=== build-client: 完成 chunk ${chunk.name} (${Math.round(statSync(built.outfile).size / 1024)} KB) ===`)
  }
}

const entrypoint = process.argv[1]
const invokedDirectly = entrypoint !== undefined
  && realpathSync(resolve(entrypoint)) === realpathSync(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  try {
    const deadline = buildDeadline()
    const timeout = remainingTime(deadline)
    const result = spawnSync(process.execPath, ['scripts/build/build-artifact.mjs', '--client-only'], {
      cwd: ROOT, stdio: 'inherit', timeout, env: { ...process.env, DSH_BUILD_DEADLINE_NS: deadlineValue(deadline) },
    })
    checkDeadline(deadline)
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error('client build failed')
  } catch (error) {
    console.error(`build-client: ${error.message}`)
    process.exitCode = 1
  }
}
