import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildClientBundle } from '../../scripts/build/build-client.mjs'
import { CLIENT_MODULE_ID, CLIENT_SLOT_NAMES, loadClientArtifact } from '../../scripts/build/client-artifact.mjs'

/**
 * The installable-bundle contract (M4): `dsh plugin add <tarball>` reads
 * `dsh.bundle.patch` from the installed copy and mounts the rows it names, so
 * the patch file, the published file list, and the package entry points must
 * agree with each other and keep existing after a future refactor.
 *
 * The client-build tests bundle the real entry into a temporary directory and
 * load the artifact through a simulated host loader; the rest is read-only. A
 * run writes only under the OS temporary directory and never to the repository.
 */
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')

/** The published file list, exactly — npm's `files` whitelist is a set. */
const PUBLISHED_FILES = ['lib/**/*.js', 'lib/**/*.d.ts', 'cordis.patch.yml', 'README.md', 'LICENSE']

/** Paths the tarball must never contain: build/test/docs inputs and artifacts. */
const FORBIDDEN_PACK_PREFIXES = ['src/', 'tests/', 'docs/', '.dsh-cowork/', '.agents/', 'scripts/', 'tools/']
const FORBIDDEN_PACK_EXTENSIONS = ['.tgz', '.tsbuildinfo']

const CLIENT_BUILD_SCRIPT = resolve(root, 'scripts/build/build-client.mjs')

/**
 * The unminified client bundle measures about 15.7 MB and the minified one
 * about 9.4 MB. This ceiling proves only that `--minify` ran; the release byte
 * budget on the packed artifact is `npm run pack:check` (R7 stage 1b).
 */
const COMPRESSED_CLIENT_CEILING_BYTES = 13 * 1024 * 1024

const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
const patchText = readFileSync(resolve(root, pkg.dsh?.bundle?.patch ?? 'cordis.patch.yml'), 'utf8')

/** Build the real client bundle into a fresh temporary directory. */
function temporaryClientBuild(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-client-bundle-'))
  const outfile = join(dir, 'client.js')
  buildClientBundle({ outfile, ...options })
  return { dir, outfile }
}

/** Run the build CLI with DSH_COWORK_SOURCEMAP set, or removed when undefined. */
function runClientBuildCli(outfile, sourcemapValue) {
  const env = { ...process.env }
  delete env.DSH_COWORK_SOURCEMAP
  if (sourcemapValue !== undefined) env.DSH_COWORK_SOURCEMAP = sourcemapValue
  return spawnSync(process.execPath, [CLIENT_BUILD_SCRIPT, `--outfile=${outfile}`], {
    cwd: root,
    encoding: 'utf8',
    timeout: 120_000,
    env,
  })
}

/** A minimal loader closure; `withApply: false` drops the entry's apply export. */
function syntheticBundle({ withApply }) {
  const slots = CLIENT_SLOT_NAMES.map((name) => JSON.stringify(name)).join(', ')
  const entry = withApply
    ? `{ inject: ['slots'], apply() {}, slots: [${slots}] }`
    : `{ inject: ['slots'], slots: [${slots}] }`
  return `window.__ModuleLoader__.load({ id: ${JSON.stringify(CLIENT_MODULE_ID)}, factory: (require) => {
    require("react"); require("react/jsx-runtime"); require("react-dom");
    return (${entry});
  } });`
}

test('package.json keeps the identity and entry points a bundle install relies on', () => {
  assert.equal(pkg.name, 'dsh-project-cowork')
  assert.equal(pkg.version, '0.2.1')
  assert.notEqual(pkg.private, true, 'the package is publishable')
  assert.equal(pkg.publishConfig?.access, 'public', 'package must publish publicly')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, './lib/index.js')
  assert.equal(pkg.types, './lib/types/index.d.ts')
  assert.equal(pkg.exports?.['.']?.default, './lib/index.js')
  assert.equal(pkg.exports?.['.']?.types, './lib/types/index.d.ts')
  assert.equal(pkg.exports?.['./client']?.default, './lib/client.js', 'the client entry must stay exported')
  assert.equal(pkg.exports?.['./package.json'], './package.json')
})

test('dsh.client declares the web platform and its sidebar/workspace injections', () => {
  assert.equal(pkg.dsh?.client?.platform, 'web')
  assert.deepEqual(pkg.dsh.client.inject, [
    '@deepseek-ai/dsh-client-ui-sidebar-right',
    '@deepseek-ai/dsh-client-ui-workspace',
  ])
})

test('dsh.bundle.patch names the tracked patch file that ships in the tarball', () => {
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.ok(existsSync(resolve(root, 'cordis.patch.yml')), 'cordis.patch.yml must exist at the package root')
})

test('the published file list is exactly the runtime Javascript, declarations, patch, README and LICENSE', () => {
  assert.ok(Array.isArray(pkg.files), 'package.json must declare a files whitelist')
  assert.deepEqual(
    [...pkg.files].sort(),
    [...PUBLISHED_FILES].sort(),
    'files must whitelist exactly lib, cordis.patch.yml, README.md and LICENSE',
  )
  for (const name of ['README.md', 'LICENSE']) {
    assert.ok(existsSync(resolve(root, name)), `${name} is whitelisted and must exist`)
  }
})

test('cordis.patch.yml has one insert row: id dsh-cowork under the installed name', () => {
  const insertLines = patchText.split('\n').filter((line) => /^\s*-\s*insert:\s*$/.test(line))
  assert.equal(insertLines.length, 1, 'the bundle patch must declare exactly one insert block')

  const ids = [...patchText.matchAll(/^\s*(?:-\s*)?id:\s*(.+?)\s*$/gm)].map((match) => match[1].replace(/^['"]|['"]$/g, ''))
  assert.deepEqual(ids, ['dsh-cowork'], 'exactly one loader id, and it is dsh-cowork')

  const names = [...patchText.matchAll(/^\s*(?:-\s*)?name:\s*(.+?)\s*$/gm)].map((match) =>
    match[1].replace(/^['"]|['"]$/g, ''),
  )
  assert.deepEqual(names, [pkg.name], 'the inserted row resolves the installed package by its own name')
})

test('npm pack ships only the runtime files, never sources, tests, docs or artifacts', () => {
  // npm writes to its cache even for a dry run. Keep that cache inside the
  // test so a root-owned or otherwise broken user cache cannot decide this
  // repository's packaging result.
  const cache = mkdtempSync(join(tmpdir(), 'cowork-npm-cache-'))
  try {
    const raw = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
      env: { ...process.env, npm_config_cache: cache },
    })
    const manifest = JSON.parse(raw)[0]
    const paths = manifest.files.map((file) => file.path)

    assert.ok(paths.length > 0, 'npm pack reported no files')
    assert.ok(paths.includes('package.json'), 'npm always packs package.json')

    const unexpected = paths.filter(
      (path) =>
        !(path === 'package.json' || path === 'cordis.patch.yml' || path === 'README.md' || path === 'LICENSE' || path.startsWith('lib/')),
    )
    assert.deepEqual(unexpected, [], `npm pack included files outside the contract: ${unexpected.join(', ')}`)

    const forbidden = paths.filter(
      (path) =>
        FORBIDDEN_PACK_PREFIXES.some((prefix) => path.startsWith(prefix)) ||
        FORBIDDEN_PACK_EXTENSIONS.some((extension) => path.endsWith(extension)),
    )
    assert.deepEqual(forbidden, [], `npm pack included development paths: ${forbidden.join(', ')}`)
    const maps = paths.filter((path) => path.endsWith('.map'))
    assert.deepEqual(maps, [], 'source maps must never ship')

    for (const entry of manifest.files) {
      assert.ok(entry.size > 0, `${entry.path} must not be empty in the tarball`)
    }
  } finally {
    rmSync(cache, { recursive: true, force: true })
  }
})

test('the minified client bundle keeps the host loader and entry contract', () => {
  const { dir, outfile } = temporaryClientBuild()
  try {
    const source = readFileSync(outfile, 'utf8')
    const entry = loadClientArtifact(source)
    assert.deepEqual([...entry.inject], ['slots'], 'the host precheck requires the slots service')
    assert.equal(typeof entry.apply, 'function', 'the host calls the entry apply on mount')
    for (const slotName of CLIENT_SLOT_NAMES) {
      assert.ok(source.includes(slotName), `the bundle lost literal slot name ${slotName}`)
    }
    assert.ok(!existsSync(`${outfile}.map`), 'a build without DSH_COWORK_SOURCEMAP must not emit a source map')

    const size = statSync(outfile).size
    assert.ok(
      size < COMPRESSED_CLIENT_CEILING_BYTES,
      `client bundle is ${(size / 1024 / 1024).toFixed(1)} MiB, over the ${COMPRESSED_CLIENT_CEILING_BYTES / 1024 / 1024} MiB ceiling; --minify did not run`,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the simulated loader rejects a synthetic bundle that drops apply', () => {
  assert.doesNotThrow(() => loadClientArtifact(syntheticBundle({ withApply: true })))
  assert.throws(() => loadClientArtifact(syntheticBundle({ withApply: false })), /apply/)
})

test('DSH_COWORK_SOURCEMAP alone decides whether the client build emits a map', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-client-map-'))
  try {
    const offOutfile = join(dir, 'off', 'client.js')
    mkdirSync(dirname(offOutfile), { recursive: true })
    const off = runClientBuildCli(offOutfile, undefined)
    assert.equal(off.status, 0, `build without DSH_COWORK_SOURCEMAP failed\n${off.stdout}\n${off.stderr}`)
    assert.ok(existsSync(offOutfile), 'the build must write the client bundle')
    assert.ok(!existsSync(`${offOutfile}.map`), 'an unset DSH_COWORK_SOURCEMAP must not emit a source map')

    const onOutfile = join(dir, 'on', 'client.js')
    mkdirSync(dirname(onOutfile), { recursive: true })
    const on = runClientBuildCli(onOutfile, '1')
    assert.equal(on.status, 0, `build with DSH_COWORK_SOURCEMAP=1 failed\n${on.stdout}\n${on.stderr}`)
    assert.ok(existsSync(`${onOutfile}.map`), 'DSH_COWORK_SOURCEMAP=1 must emit a source map')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
