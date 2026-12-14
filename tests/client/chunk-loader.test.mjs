import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'
const loader = await import('../../src/client/chunk-loader.ts')

/** Run one callback with a temporary global require (the host closure binding in Node tests). */
async function withRequire(value, callback) {
  const had = Object.hasOwn(globalThis, 'require')
  const previous = globalThis.require
  if (value === undefined) delete globalThis.require
  else globalThis.require = value
  try {
    return await callback()
  } finally {
    if (had) globalThis.require = previous
    else delete globalThis.require
  }
}

test('a missing host loader is a failed chunk, not a throw', async () => {
  await withRequire(undefined, async () => {
    const result = await loader.loadClientChunk('pele')
    assert.equal(result.ok, false)
    assert.match(result.message, /宿主不支持按需加载/)
    assert.match(result.message, /pele/)
  })
  await withRequire(() => {}, async () => {
    const result = await loader.loadClientChunk('pele')
    assert.equal(result.ok, false)
    assert.match(result.message, /宿主不支持按需加载/)
  })
})

test('a loaded chunk returns its exports and a malformed one reports the failure', async () => {
  const seen = []
  await withRequire({ async: async (spec) => { seen.push(spec); return { value: 1 } } }, async () => {
    const result = await loader.loadClientChunk('codemirror')
    assert.equal(result.ok, true)
    if (result.ok) assert.deepEqual(result.module, { value: 1 })
  })
  assert.deepEqual(seen, ['./client.codemirror.js'])
  await withRequire({ async: async () => null }, async () => {
    const result = await loader.loadClientChunk('pele')
    assert.equal(result.ok, false)
    assert.match(result.message, /没有导出/)
  })
  await withRequire({ async: async () => 'not-an-object' }, async () => {
    const result = await loader.loadClientChunk('pele')
    assert.equal(result.ok, false)
    assert.match(result.message, /没有导出/)
  })
})

test('a rejected chunk script reports the underlying reason', async () => {
  await withRequire({ async: async () => { throw new Error('chunk boom') } }, async () => {
    const result = await loader.loadClientChunk('excalidraw')
    assert.equal(result.ok, false)
    assert.match(result.message, /chunk boom/)
  })
  await withRequire({ async: async () => { throw 'plain failure' } }, async () => {
    const result = await loader.loadClientChunk('excalidraw')
    assert.equal(result.ok, false)
    assert.match(result.message, /plain failure/)
  })
})
