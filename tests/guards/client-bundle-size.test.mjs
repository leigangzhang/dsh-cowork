import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CLIENT_BUNDLE_LIMIT_BYTES,
  CLIENT_CHUNKS,
  buildClient,
  chunkBuildArgs,
  clientBuildArgs,
  clientBundleSizeProblems,
} from '../../scripts/build/build-client.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

/** Run one callback with a temporary DSH_COWORK_SOURCEMAP value. */
function withSourcemapEnv(value, callback) {
  const previous = process.env.DSH_COWORK_SOURCEMAP
  const previousCoverage = process.env.DSH_COWORK_COVERAGE
  delete process.env.DSH_COWORK_COVERAGE
  if (value === undefined) delete process.env.DSH_COWORK_SOURCEMAP
  else process.env.DSH_COWORK_SOURCEMAP = value
  try {
    return callback()
  } finally {
    if (previous === undefined) delete process.env.DSH_COWORK_SOURCEMAP
    else process.env.DSH_COWORK_SOURCEMAP = previous
    if (previousCoverage === undefined) delete process.env.DSH_COWORK_COVERAGE
    else process.env.DSH_COWORK_COVERAGE = previousCoverage
  }
}

test('the first-screen client bundle stays within the 4 MiB guard', () => {
  assert.equal(CLIENT_BUNDLE_LIMIT_BYTES, 4 * 1024 * 1024, 'the 4 MiB ceiling is not raised by this change')
  const file = resolve(root, 'lib/client.js')
  assert.equal(existsSync(file), true, 'lib/client.js is missing; run npm run build first')
  assert.deepEqual(clientBundleSizeProblems(statSync(file).size), [])
  assert.equal(typeof buildClient, 'function')
})

test('the size guard rejects an oversized synthetic bundle', () => {
  const over = clientBundleSizeProblems(CLIENT_BUNDLE_LIMIT_BYTES + 1)
  assert.equal(over.length, 1)
  assert.match(over[0], /over 4\.0 MiB/)
  assert.deepEqual(clientBundleSizeProblems(CLIENT_BUNDLE_LIMIT_BYTES), [])
  assert.match(clientBundleSizeProblems(Number.NaN)[0], /not a byte count/)
})

test('source maps are opt-in, builds are minified, and every heavy chunk is registered', () => {
  assert.deepEqual(CLIENT_CHUNKS.map((chunk) => chunk.name).sort(), ['codemirror', 'excalidraw', 'pele'])
  withSourcemapEnv(undefined, () => {
    assert.equal(clientBuildArgs().includes('--sourcemap'), false)
    assert.equal(clientBuildArgs().includes('--minify'), true)
  })
  withSourcemapEnv('1', () => {
    assert.equal(clientBuildArgs().includes('--sourcemap'), true)
  })
  withSourcemapEnv('0', () => {
    assert.equal(clientBuildArgs().includes('--sourcemap'), false)
    assert.equal(chunkBuildArgs({ chunk: CLIENT_CHUNKS[0] }).includes('--sourcemap'), false)
  })
  withSourcemapEnv('1', () => {
    process.env.DSH_COWORK_COVERAGE = '1'
    assert.equal(clientBuildArgs().includes('--minify'), false, 'coverage builds keep source lines for V8 mapping')
    assert.equal(chunkBuildArgs({ chunk: CLIENT_CHUNKS[0] }).includes('--minify'), true, 'chunks stay minified')
  })
  const chunkArgs = chunkBuildArgs({ chunk: CLIENT_CHUNKS[0] })
  const banner = chunkArgs.find((arg) => arg.startsWith('--banner:js=')) ?? ''
  assert.match(banner, /chunk: "client\.excalidraw\.js"/)
  for (const chunk of CLIENT_CHUNKS) {
    const outfile = join(root, 'lib', `client.${chunk.name}.js`)
    assert.equal(existsSync(outfile), true, `${outfile} is missing; run npm run build first`)
    const text = readFileSync(outfile, 'utf8')
    assert.equal(text.includes(`window.__ModuleLoader__.load({ id: "dsh-project-cowork", chunk: "client.${chunk.name}.js"`), true)
    assert.equal(/require\(["']node:/.test(text), false)
  }
  // The main bundle must not carry the heavy libraries it used to inline.
  const main = readFileSync(join(root, 'lib/client.js'), 'utf8')
  assert.equal(main.includes('excalidraw'), true, 'the loader chunk name stays in the main bundle')
  assert.equal(main.includes('Symbol.for("react.element")'), false)
})
