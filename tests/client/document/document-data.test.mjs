/**
 * Document reads and the panel event stream: path/query shape, minimal view
 * validation, preserved error codes, ordered parallel reads, and the named
 * SSE frame filter (with no EventSource in the runtime).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const { PanelApiError } = await import('../../../src/client/api.ts')
const {
  fetchDocumentView,
  fetchDocumentViews,
  subscribeDocumentEvents,
} = await import('../../../src/client/document/document-data.ts')
const { PANEL_STREAM_NAME } = await import('../../../src/protocol/index.ts')

function responseOf(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body
    },
  }
}

function withFetch(responses, run) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    return responses.shift()
  }
  return Promise.resolve(run(calls)).finally(() => {
    globalThis.fetch = original
  })
}

function viewOf(documentId, overrides = {}) {
  return {
    item: {
      documentId,
      planId: null,
      taskId: null,
      title: 'Title',
      path: 'docs/a.md',
      kind: 'markdown',
      text: 'body',
      revision: 1,
      createdAt: '2026-12-15T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z',
    },
    threads: [],
    suggestions: [],
    elementSuggestions: [],
    confirmedRevision: null,
    ...overrides,
  }
}

test('fetchDocumentView reads one encoded document path with the session query', async () => {
  const body = viewOf('doc/1')
  const signal = new AbortController().signal
  await withFetch([responseOf(200, body)], async (calls) => {
    assert.equal(await fetchDocumentView('session 1', 'doc/1', signal), body)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, '/api/cowork/documents/doc%2F1?sessionId=session+1')
    assert.equal(calls[0].init.method, 'GET')
    assert.equal(calls[0].init.cache, 'no-store')
    assert.equal(calls[0].init.credentials, 'same-origin')
    assert.equal(calls[0].init.signal, signal)
  })
})

test('fetchDocumentView rejects malformed views with an internal error and keeps server codes', async () => {
  const invalid = [
    null,
    { item: 'nope' },
    viewOf('d1', { item: { ...viewOf('d1').item, title: 5 } }),
    viewOf('d1', { threads: 'no' }),
    viewOf('d1', { suggestions: null }),
  ]
  for (const body of invalid) {
    await withFetch([responseOf(200, body)], async () => {
      await assert.rejects(fetchDocumentView('s1', 'd1'), (error) => {
        assert.ok(error instanceof PanelApiError)
        assert.equal(error.code, 'internal')
        assert.match(error.message, /返回了无法识别的内容/)
        return true
      })
    })
  }
  await withFetch([responseOf(404, { ok: false, error: { code: 'unknown_item', message: 'missing' } })], async () => {
    await assert.rejects(fetchDocumentView('s1', 'missing'), (error) => {
      assert.ok(error instanceof PanelApiError)
      assert.equal(error.code, 'unknown_item')
      return true
    })
  })
})

test('fetchDocumentViews reads in parallel, keeps caller order and short-circuits empty input', async () => {
  await withFetch([], async (calls) => {
    assert.deepEqual(await fetchDocumentViews('s1', []), [])
    assert.equal(calls.length, 0)
  })
  const first = viewOf('d1')
  const second = viewOf('d2')
  await withFetch([responseOf(200, first), responseOf(200, second)], async (calls) => {
    const views = await fetchDocumentViews('s1', ['d1', 'd2'])
    assert.deepEqual(views, [first, second])
    assert.deepEqual(calls.map((call) => call.url), [
      '/api/cowork/documents/d1?sessionId=s1',
      '/api/cowork/documents/d2?sessionId=s1',
    ])
  })
})

test('subscribeDocumentEvents is a no-op without EventSource', () => {
  const original = globalThis.EventSource
  delete globalThis.EventSource
  try {
    let changed = 0
    const dispose = subscribeDocumentEvents('s1', () => {
      changed += 1
    })
    assert.equal(typeof dispose, 'function')
    assert.doesNotThrow(() => dispose())
    assert.equal(changed, 0)
  } finally {
    if (original !== undefined) globalThis.EventSource = original
  }
})

test('subscribeDocumentEvents reads the named event and reloads only on document frames', () => {
  const original = globalThis.EventSource
  const instances = []
  class FakeEventSource {
    constructor(url) {
      this.url = url
      this.listeners = new Map()
      this.removed = []
      this.closed = false
      instances.push(this)
    }

    addEventListener(name, listener) {
      this.listeners.set(name, listener)
    }

    removeEventListener(name, listener) {
      this.removed.push([name, listener])
      if (this.listeners.get(name) === listener) this.listeners.delete(name)
    }

    close() {
      this.closed = true
    }

    emit(name, data) {
      const listener = this.listeners.get(name)
      if (listener !== undefined) listener({ data })
    }
  }
  globalThis.EventSource = FakeEventSource
  try {
    let changed = 0
    const dispose = subscribeDocumentEvents('session 1', () => {
      changed += 1
    })
    assert.equal(instances.length, 1)
    const source = instances[0]
    assert.equal(source.url, '/api/cowork/events?sessionId=session+1')
    assert.equal(source.listeners.has(PANEL_STREAM_NAME), true)

    const emit = (frame) => source.emit(PANEL_STREAM_NAME, typeof frame === 'string' ? frame : JSON.stringify(frame))
    emit({ type: 'hello', protocolVersion: '2.0.0', seq: 1 })
    emit({ type: 'resync', reason: 'behind' })
    emit({ type: 'event', event: { type: 'document.created' } })
    emit({ type: 'event', event: { type: 'annotation.added' } })
    emit({ type: 'event', event: { type: 'suggestion.proposed' } })
    assert.equal(changed, 5)

    emit({ type: 'event', event: { type: 'task.updated' } })
    emit({ type: 'event', event: { type: 'document' } })
    emit({ type: 'event' })
    emit({ type: 'event', event: {} })
    emit({ type: 'heartbeat', at: '2026-12-15T00:00:00.000Z' })
    emit({ type: 'runtime', runtime: {} })
    emit({ type: 5 })
    emit('not json')
    emit('null')
    emit('[]')
    emit('"text"')
    assert.equal(changed, 5)

    source.emit('other.event', JSON.stringify({ type: 'hello' }))
    assert.equal(changed, 5)

    dispose()
    assert.equal(source.closed, true)
    assert.equal(source.removed.length, 1)
    assert.equal(source.removed[0][0], PANEL_STREAM_NAME)
    source.emit(PANEL_STREAM_NAME, JSON.stringify({ type: 'hello' }))
    assert.equal(changed, 5)
  } finally {
    if (original === undefined) delete globalThis.EventSource
    else globalThis.EventSource = original
  }
})
