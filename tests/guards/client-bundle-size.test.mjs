import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CLIENT_BUNDLE_LIMIT_BYTES,
  CLIENT_CHUNKS,
  buildClient,
  bundleClient,
  bundleChunk,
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

test('the first-screen client bundle stays within the 4 MiB guard', (t) => {
  assert.equal(CLIENT_BUNDLE_LIMIT_BYTES, 4 * 1024 * 1024)
  const outDir = mkdtempSync(join(tmpdir(), 'cowork-bundle-size-'))
  t.after(() => rmSync(outDir, { recursive: true, force: true }))
  buildClient({ root, outDir, sourcemap: false, minify: true })
  const mainFile = join(outDir, 'client.js')
  assert.deepEqual(clientBundleSizeProblems(statSync(mainFile).size), [])
  const main = readFileSync(mainFile, 'utf8')
  assert.equal(main.includes('excalidraw'), true, 'the loader chunk name stays in the main bundle')
  assert.equal(main.includes('Symbol.for("react.element")'), false)
  for (const chunk of CLIENT_CHUNKS) {
    const outfile = join(outDir, `client.${chunk.name}.js`)
    const text = readFileSync(outfile, 'utf8')
    assert.equal(text.includes(`window.__ModuleLoader__.load({ id: "dsh-project-cowork", chunk: "client.${chunk.name}.js"`), true)
    assert.equal(/require\(["']node:/.test(text), false)
    assert.equal(existsSync(outfile + '.map'), false)
  }
  assert.equal(existsSync(mainFile + '.map'), false)
})

test('bundle and chunk creation share the caller deadline and cancellation', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-client-deadline-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outfile = join(dir, 'client.js')
  const signal = AbortSignal.abort()
  assert.throws(() => bundleClient({ outfile, signal }), /cancelled/)
  assert.throws(() => bundleChunk({ outfile, chunk: CLIENT_CHUNKS[0], deadline: 0 }), /deadline/)
  assert.equal(existsSync(outfile), false)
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
  for (const chunk of CLIENT_CHUNKS) {
    const args = chunkBuildArgs({ chunk })
    const banner = args.find((arg) => arg.startsWith('--banner:js=')) ?? ''
    assert.match(banner, new RegExp(`chunk: "client\\.${chunk.name}\\.js"`))
  }
})
