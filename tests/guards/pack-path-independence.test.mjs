import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkoutPathProblems, sourceMapPathProblems } from '../../scripts/build/checkout-paths.mjs'
import { bundleChunk, bundleClient } from '../../scripts/build/build-client.mjs'
import { packArtifact } from '../../scripts/evidence/evidence-compose.mjs'

/**
 * KI-96: `artifactSha256` must identify the built artifact, not the checkout
 * directory. A symlinked `node_modules` used to make esbuild resolve the link to
 * its real path and write that path into `lib/client.js`, so two checkouts of
 * one commit packed to different digests. The build now keeps module paths
 * lexical and the pack refuses a bundle that still embeds a checkout path.
 */

function temporaryDirectory(prefix) {
  // macOS /var is a symlink to /private/var; a lexical cwd makes esbuild's
  // --preserve-symlinks emit absolute paths for the checkout's own files.
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

/** A minimal client checkout whose entry imports one package from node_modules. */
function clientFixture(root) {
  const dependency = join(root, 'node_modules', 'fixture-dep')
  mkdirSync(dependency, { recursive: true })
  writeFileSync(join(dependency, 'package.json'), '{"name":"fixture-dep","version":"1.0.0","main":"index.js"}\n')
  writeFileSync(join(dependency, 'index.js'), 'export const value = "fixture"\n')
  mkdirSync(join(root, 'src', 'client'), { recursive: true })
  writeFileSync(join(root, 'src', 'client', 'index.tsx'), 'import { value } from "fixture-dep"\nexport const result = value\n')
}

/** A publishable package fixture with a `lib/client.js` the caller supplies. */
function packageFixture(root, clientBundle) {
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({
    name: 'pack-path-fixture',
    version: '1.0.0',
    files: ['lib/**/*.js', 'lib/**/*.d.ts', 'LICENSE'],
  }, null, 2)}\n`)
  mkdirSync(join(root, 'lib', 'types'), { recursive: true })
  writeFileSync(join(root, 'lib', 'index.js'), 'export const built = 1\n')
  writeFileSync(join(root, 'lib', 'client.js'), clientBundle)
  writeFileSync(join(root, 'lib', 'types', 'index.d.ts'), 'export declare const built: 1\n')
  writeFileSync(join(root, 'LICENSE'), 'fixture license\n')
}

test('checkoutPathProblems separates lexical module paths from resolved ones', () => {
  const root = temporaryDirectory('cowork-checkout-paths-')
  try {
    assert.deepEqual(checkoutPathProblems('// node_modules/pkg/index.js\nconst value = 1\n', root), [])
    assert.deepEqual(checkoutPathProblems('// src/client/index.tsx\n', root), [])
    assert.ok(checkoutPathProblems('// ../shared/node_modules/pkg/index.js\n', root)
      .some((problem) => problem.includes('resolves outside the checkout')))
    assert.ok(checkoutPathProblems(`import "${join(root, 'lib', 'x.js')}"\n`, root)
      .some((problem) => problem.includes('absolute checkout path')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('sourceMapPathProblems reads entries relative to the map directory', () => {
  const root = temporaryDirectory('cowork-source-map-paths-')
  const mapDirectory = join(root, 'lib')
  try {
    const inside = JSON.stringify({ sources: ['../src/client/index.tsx', '../node_modules/pkg/index.js'] })
    assert.deepEqual(sourceMapPathProblems(inside, root, mapDirectory), [])
    const outside = JSON.stringify({ sources: ['../../shared/node_modules/pkg/index.js'] })
    assert.ok(sourceMapPathProblems(outside, root, mapDirectory)
      .some((problem) => problem.includes('resolves outside the checkout')))
    const absolute = JSON.stringify({ sources: [join(root, 'src', 'client', 'index.tsx')] })
    assert.ok(sourceMapPathProblems(absolute, root, mapDirectory)
      .some((problem) => problem.includes('is absolute')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a symlinked node_modules builds the same bundle at any checkout path', () => {
  const base = temporaryDirectory('cowork-symlink-build-')
  try {
    const real = join(base, 'checkout-real')
    const linked = join(base, 'checkout-linked')
    mkdirSync(real, { recursive: true })
    mkdirSync(linked, { recursive: true })
    clientFixture(real)
    mkdirSync(join(linked, 'src', 'client'), { recursive: true })
    writeFileSync(join(linked, 'src', 'client', 'index.tsx'), 'import { value } from "fixture-dep"\nexport const result = value\n')
    symlinkSync(join(real, 'node_modules'), join(linked, 'node_modules'), 'dir')

    const fromReal = bundleClient({ root: real, sourcemap: true })
    const fromLinked = bundleClient({ root: linked, sourcemap: true })
    assert.equal(fromLinked.output, fromReal.output, 'the bundle must not depend on the checkout path')
    assert.equal(
      readFileSync(`${fromLinked.outfile}.map`, 'utf8'),
      readFileSync(`${fromReal.outfile}.map`, 'utf8'),
      'the source map must not depend on the checkout path',
    )

    // Negative control: without --preserve-symlinks the linked checkout embeds
    // the real path, which is the regression KI-96 reported. Minification strips
    // module annotations from the JS, so the map carries the leaked source path
    // and the guard must reject it instead of packing a different digest.
    assert.throws(
      () => bundleClient({ root: linked, sourcemap: true, preserveSymlinks: false }),
      /依赖检出路径/,
    )
    const leakedMap = readFileSync(join(linked, 'lib', 'client.js.map'), 'utf8')
    assert.ok(sourceMapPathProblems(leakedMap, linked, join(linked, 'lib')).length > 0)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('a lazily loaded chunk keeps the same output and map at either checkout path', () => {
  const base = temporaryDirectory('cowork-symlink-chunk-')
  try {
    const real = join(base, 'checkout-real')
    const linked = join(base, 'checkout-linked')
    mkdirSync(real, { recursive: true })
    mkdirSync(join(linked, 'src', 'client'), { recursive: true })
    clientFixture(real)
    symlinkSync(join(real, 'node_modules'), join(linked, 'node_modules'), 'dir')
    const chunk = { name: 'probe', source: 'import { value } from "fixture-dep"\nexport const result = value\n' }
    const fromReal = bundleChunk({ root: real, chunk, sourcemap: true })
    const fromLinked = bundleChunk({ root: linked, chunk, sourcemap: true })
    assert.equal(fromLinked.output, fromReal.output, 'the chunk must not depend on the checkout path')
    assert.equal(
      readFileSync(`${fromLinked.outfile}.map`, 'utf8'),
      readFileSync(`${fromReal.outfile}.map`, 'utf8'),
      'the chunk source map must not depend on the checkout path',
    )
    assert.throws(
      () => bundleChunk({ root: linked, chunk, sourcemap: true, preserveSymlinks: false }),
      /依赖检出路径/,
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('packArtifact refuses a published file that embeds its checkout path', () => {
  const root = temporaryDirectory('cowork-pack-leak-')
  try {
    packageFixture(root, '// ../shared/node_modules/pkg/index.js\nexport const value = 1\n')
    assert.throws(() => packArtifact(root), /depends on the checkout path/)
    packageFixture(root, '// node_modules/pkg/index.js\nexport const value = 1\n')
    const first = packArtifact(root).artifactSha256
    const second = packArtifact(root).artifactSha256
    assert.match(first, /^[0-9a-f]{64}$/)
    assert.equal(second, first, 'packing one checkout twice must keep the digest stable')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
