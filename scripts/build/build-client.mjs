#!/usr/bin/env node
/**
 * Build the browser half into `lib/client.js`.
 *
 * The host's client module loader (`window.__ModuleLoader__`) expects one
 * pre-bundled CJS closure per plugin, with `react` / `react/jsx-runtime` left to
 * the host's module table. The esbuild binary comes from this repository's
 * devDependencies, so the build is reproducible without a DSH source checkout.
 *
 * The artifact is minified. Source maps are development-only: release builds
 * omit them so the packed artifact stays small, and setting
 * DSH_COWORK_SOURCEMAP=1 is the only way to emit `lib/client.js.map`.
 *
 * Usage: node scripts/build/build-client.mjs [--outfile=<path>]
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CLIENT_MODULE_ID, loadClientArtifact } from './client-artifact.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const ENTRY = join(ROOT, 'src', 'client', 'index.tsx')
const OUTFILE = join(ROOT, 'lib', 'client.js')
const ESBUILD_BIN = join(ROOT, 'node_modules', 'esbuild', 'bin', 'esbuild')
const PACKAGE_NAME = CLIENT_MODULE_ID
const SOURCEMAP_ENV = 'DSH_COWORK_SOURCEMAP'

const BANNER = `window.__ModuleLoader__.load({ id: ${JSON.stringify(PACKAGE_NAME)}, factory: (require) => { var module = { exports: {} }; var exports = module.exports;`
const FOOTER = '\n    return module.exports;\n  }\n});'

function fail(message) {
  console.error(`build-client: ${message}`)
  process.exit(1)
}

/**
 * Bundle the client entry behind the host's loader wrapper.
 *
 * @param {{ outfile?: string, sourcemap?: boolean }} [options] Build outputs.
 *   Tests pass their own outfile; the CLI writes the default `lib/client.js`.
 * @returns {string} The written bundle path.
 */
export function buildClientBundle(options = {}) {
  const outfile = options.outfile ?? OUTFILE
  const sourcemap = options.sourcemap ?? false
  if (!existsSync(ESBUILD_BIN)) {
    throw new Error('找不到本地 esbuild；先运行 npm install')
  }

  const args = [
    '--bundle',
    ENTRY,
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
    // conditions; its CSS export has no `default`, so the build must ask for the
    // production condition explicitly.
    '--conditions=production',
    '--define:process.env.NODE_ENV="production"',
    // One minified closure is the host contract; see client-artifact.mjs for
    // why the entry contract is verified by loading the artifact.
    '--minify',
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
  if (sourcemap) args.push('--sourcemap')

  const result = spawnSync(ESBUILD_BIN, args, { cwd: ROOT, stdio: 'inherit' })
  if (result.error !== undefined) throw new Error(`esbuild 启动失败：${result.error.message}`)
  if (result.status !== 0) throw new Error(`esbuild 退出码 ${result.status ?? 'null'}`)
  // A previous build's map must not describe this bundle when maps are off.
  if (!sourcemap) rmSync(`${outfile}.map`, { force: true })
  return outfile
}

/** @param {string[]} argv CLI arguments after the script path. @returns {string} The bundle output path. */
function parseArguments(argv) {
  let outfile = OUTFILE
  for (const argument of argv) {
    if (!argument.startsWith('--outfile=')) throw new Error(`未知参数：${argument}`)
    outfile = resolve(ROOT, argument.slice('--outfile='.length))
  }
  return outfile
}

function main() {
  const outfile = parseArguments(process.argv.slice(2))
  const sourcemap = process.env[SOURCEMAP_ENV] === '1'
  console.log(`=== build-client: ${ENTRY} → ${outfile} ===`)
  buildClientBundle({ outfile, sourcemap })
  loadClientArtifact(readFileSync(outfile, 'utf8'))
  const size = statSync(outfile).size
  console.log(`=== build-client: 完成 ${outfile} (${Math.round(size / 1024)} KB) ===`)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main()
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
}
