#!/usr/bin/env node
/**
 * Build the browser half into `lib/client.js`.
 *
 * The host's client module loader (`window.__ModuleLoader__`) expects one
 * pre-bundled CJS closure per plugin, with `react` / `react/jsx-runtime` left to
 * the host's module table. The esbuild binary comes from this repository's
 * devDependencies, so the build is reproducible without a DSH source checkout.
 *
 * Source maps are development-only. Release builds omit them so the packed
 * artifact stays small; set DSH_COWORK_SOURCEMAP=1 to emit `lib/client.js.map`.
 *
 * The output must not depend on the checkout directory: esbuild normally
 * resolves a symlinked `node_modules` to its real path and writes that path into
 * each module annotation, which changes `artifactSha256` between checkouts of
 * one commit (KI-96). `--preserve-symlinks` keeps the annotation inside the
 * checkout, and the bundle is rejected if a checkout path still leaks through.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkoutPathProblems, sourceMapPathProblems } from './checkout-paths.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const ESBUILD_BIN = join(ROOT, 'node_modules', 'esbuild', 'bin', 'esbuild')
const PACKAGE_NAME = 'dsh-project-cowork'

const BANNER = `window.__ModuleLoader__.load({ id: ${JSON.stringify(PACKAGE_NAME)}, factory: (require) => { var module = { exports: {} }; var exports = module.exports;`
const FOOTER = '\n    return module.exports;\n  }\n});'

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
 * @param {boolean} [options.preserveSymlinks] Keep symlinked module paths lexical.
 * @returns {string[]} esbuild arguments.
 */
export function clientBuildArgs({
  root = ROOT,
  outfile = join(root, 'lib', 'client.js'),
  sourcemap = process.env.DSH_COWORK_SOURCEMAP !== '0',
  preserveSymlinks = true,
} = {}) {
  const args = [
    '--bundle',
    join(root, 'src', 'client', 'index.tsx'),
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
    `--outfile=${outfile}`,
    `--banner:js=${BANNER}`,
    `--footer:js=${FOOTER}`,
    '--log-level=warning',
  ]
  if (preserveSymlinks) args.push('--preserve-symlinks')
  if (sourcemap) args.push('--sourcemap')
  return args
}

/**
 * Bundle one client entry and reject output that depends on its checkout path.
 *
 * @param {object} [options]
 * @param {string} [options.root] Checkout root.
 * @param {string} [options.outfile] Bundle destination.
 * @param {boolean} [options.sourcemap] Emit a source map.
 * @param {boolean} [options.preserveSymlinks] Keep symlinked module paths lexical.
 * @returns {{ output: string, outfile: string }} Bundle text and destination.
 */
export function bundleClient({
  root = ROOT,
  outfile = join(root, 'lib', 'client.js'),
  sourcemap = process.env.DSH_COWORK_SOURCEMAP !== '0',
  preserveSymlinks = true,
} = {}) {
  if (!existsSync(ESBUILD_BIN)) throw new Error('找不到本地 esbuild；先运行 npm install')
  const entry = join(root, 'src', 'client', 'index.tsx')
  if (!existsSync(entry)) throw new Error(`找不到客户端入口 ${entry}`)
  mkdirSync(dirname(outfile), { recursive: true })
  console.log(`=== build-client: ${entry} → ${outfile} ===`)
  const result = spawnSync(ESBUILD_BIN, clientBuildArgs({ root, outfile, sourcemap, preserveSymlinks }), {
    cwd: root,
    stdio: 'inherit',
  })
  if (result.error !== undefined) throw new Error(`esbuild 启动失败：${result.error.message}`)
  if (result.status !== 0) throw new Error(`esbuild 退出码 ${result.status ?? 'null'}`)

  const output = readFileSync(outfile, 'utf8')
  const pathProblems = checkoutPathProblems(output, root)
  const mapPath = `${outfile}.map`
  if (existsSync(mapPath)) {
    pathProblems.push(...sourceMapPathProblems(readFileSync(mapPath, 'utf8'), root, dirname(outfile)))
  }
  if (pathProblems.length > 0) {
    throw new Error(`产物依赖检出路径，artifactSha256 会随目录变化：
${pathProblems.join('\n')}`)
  }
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
  // Bundled dependencies may also export a binding named `inject`, so esbuild
  // can rename ours (for example to `inject2`). The entry is the only module
  // exported as `index_exports`; assert its export map rather than a matching
  // line anywhere in the bundle.
  const exportAt = output.lastIndexOf('__export(index_exports')
  const entryBlock = exportAt === -1 ? '' : output.slice(exportAt, exportAt + 2048)
  const entryExports = /__export\(index_exports,\s*\{([\s\S]*?)\}\);/.exec(entryBlock)
  const entryMap = entryExports?.[1] ?? ''
  if (!/inject:\s*\(\)\s*=>/.test(entryMap) || !/apply:\s*\(\)\s*=>/.test(entryMap) || !output.includes('["slots"]')) {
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
  if (!output.includes('require("react-dom")')) problems.push('react-dom 没有被保留为外部 require')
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

/**
 * Build `lib/client.js` and assert both the path and loader contracts.
 *
 * @param {object} [options]
 * @param {string} [options.root] Checkout root.
 * @param {boolean} [options.sourcemap] Emit a source map.
 * @returns {void}
 */
export function buildClient({ root = ROOT, sourcemap = process.env.DSH_COWORK_SOURCEMAP !== '0' } = {}) {
  const outfile = join(root, 'lib', 'client.js')
  const { output } = bundleClient({ root, outfile, sourcemap })
  const problems = loaderContractProblems(output)
  if (problems.length > 0) throw new Error(problems.join('\n'))
  const size = statSync(outfile).size
  console.log(`=== build-client: 完成 ${outfile} (${Math.round(size / 1024)} KB) ===`)
}

const entrypoint = process.argv[1]
const invokedDirectly = entrypoint !== undefined
  && realpathSync(resolve(entrypoint)) === realpathSync(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  try {
    buildClient()
  } catch (error) {
    console.error(`build-client: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
