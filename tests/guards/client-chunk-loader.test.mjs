import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bundleChunk } from '../../scripts/build/build-client.mjs'

const OWNER = 'dsh-project-cowork'
const CHUNK_NAME = 'client.probe.js'
const CHUNK_RE = /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/

/**
 * A host-loader simulation with the rules observed in the installed
 * `@deepseek-ai/dsh-client-modules/lib/client.js`: chunk registrations are keyed
 * `<owner>/<chunk>`, a duplicate registration is rejected until invalidation,
 * `require.async('./client.<name>.js')` loads and materializes the chunk, and
 * invalidating an owner drops its chunk factories and cache for HMR.
 */
function createHostLoader(scripts) {
  const factories = new Map()
  const cache = new Map()
  const loads = []
  const registration = {
    load(reg) {
      if (reg.chunk !== undefined && !CHUNK_RE.test(reg.chunk)) throw new Error(`invalid chunk ${reg.chunk}`)
      const id = reg.chunk === undefined ? reg.id : `${reg.id}/${reg.chunk}`
      if (factories.has(id)) throw new Error(`duplicate factory ${id}`)
      factories.set(id, reg.factory)
    },
  }
  const window = { __ModuleLoader__: registration }
  function execute(fileName) {
    const script = scripts.get(fileName)
    if (script === undefined) throw new Error(`missing script ${fileName}`)
    loads.push(fileName)
    new Function('window', script)(window)
  }
  function makeRequire(ownerId) {
    const require = (spec) => {
      if (spec === 'react') return { seed: true }
      throw new Error(`unexpected synchronous require ${spec}`)
    }
    require.async = async (spec) => {
      assert.equal(spec.startsWith('./'), true)
      const fileName = spec.slice(2)
      if (!CHUNK_RE.test(fileName)) throw new Error(`invalid chunk request ${spec}`)
      const id = `${ownerId}/${fileName}`
      if (cache.has(id)) return cache.get(id)
      if (!factories.has(id)) {
        execute(fileName)
        if (!factories.has(id)) throw new Error(`loaded without registering ${id}`)
      }
      if (!cache.has(id)) cache.set(id, factories.get(id)(makeRequire(ownerId)))
      return cache.get(id)
    }
    return require
  }
  return {
    loads,
    registration,
    require: makeRequire(OWNER),
    invalidate(ownerId) {
      for (const id of [...factories.keys()]) if (id.startsWith(`${ownerId}/`)) factories.delete(id)
      for (const id of [...cache.keys()]) if (id.startsWith(`${ownerId}/`)) cache.delete(id)
    },
  }
}

test('a built synthetic chunk registers, materializes, and reloads on invalidation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-chunk-loader-'))
  try {
    const source = 'export const answer = 42\n'
    const first = bundleChunk({ root, chunk: { name: 'probe', source }, sourcemap: false })
    const scripts = new Map([[CHUNK_NAME, readFileSync(first.outfile, 'utf8')]])
    const host = createHostLoader(scripts)
    const loaded = await host.require.async('./client.probe.js')
    assert.equal(loaded.answer, 42)
    assert.equal(host.loads.length, 1)
    // Materialization is cached: a second request does not re-execute the script.
    assert.equal(await host.require.async('./client.probe.js'), loaded)
    assert.equal(host.loads.length, 1)
    // HMR invalidation drops the chunk factory and cache; the next request
    // executes a freshly built chunk with the same registration id.
    const second = bundleChunk({ root, chunk: { name: 'probe', source: 'export const answer = 43\n' }, sourcemap: false })
    scripts.set(CHUNK_NAME, readFileSync(second.outfile, 'utf8'))
    host.invalidate(OWNER)
    const reloaded = await host.require.async('./client.probe.js')
    assert.equal(reloaded.answer, 43)
    assert.equal(host.loads.length, 2)
    // A second chunk is keyed independently; an invalid-in-name request fails.
    await assert.rejects(() => host.require.async('./client.bad name.js'), /invalid chunk request/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the synthetic chunk rejects a bundle whose registration names another chunk', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cowork-chunk-name-'))
  try {
    const first = bundleChunk({ root, chunk: { name: 'probe', source: 'export const answer = 1\n' }, sourcemap: false })
    // Execute the probe chunk under another file name: the host never learns the
    // id the loader is waiting for, so require.async fails loudly.
    const wrong = createHostLoader(new Map([['client.other.js', readFileSync(first.outfile, 'utf8')]]))
    await assert.rejects(() => wrong.require.async('./client.other.js'), /loaded without registering/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
