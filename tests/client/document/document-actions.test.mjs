/**
 * Document write commands: paths, methods, JSON bodies (optional attachments
 * omitted), minimal response validation, error-code preservation, onChanged
 * counts and the upload's base64 encoding.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const { PanelApiError } = await import('../../../src/client/api.ts')
const { createDocumentActions, documentErrorText } = await import('../../../src/client/document/document-actions.ts')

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
    calls.push({ url, init, body: init?.body === undefined ? undefined : JSON.parse(init.body) })
    return responses.shift()
  }
  return Promise.resolve(run(calls)).finally(() => {
    globalThis.fetch = original
  })
}

const ANCHOR = { quote: 'q', prefix: '', suffix: '', startLine: 1, endLine: 1, revision: 1 }
const ATTACHMENT = { name: 'a.txt', mediaType: 'text/plain', size: 2, url: '/api/cowork/a' }

test('every write hits its route with the route body and reports one change', async () => {
  let changed = 0
  const actions = createDocumentActions({
    sessionId: 'session 1',
    documentId: 'doc/1',
    onChanged: () => {
      changed += 1
    },
  })
  const responses = [
    responseOf(200, { threadId: 'th1' }),
    responseOf(200, { commentId: 'c1' }),
    responseOf(200, { ok: true }),
    responseOf(200, { sessionId: 'topic-1' }),
    responseOf(200, { revision: 2 }),
    responseOf(200, { revision: 3 }),
    responseOf(200, { ok: true }),
  ]
  await withFetch(responses, async (calls) => {
    assert.deepEqual(await actions.addAnnotation(ANCHOR, 'body'), { threadId: 'th1' })
    await actions.reply('th/1', 'reply')
    await actions.resolveThread('th/1', true)
    assert.deepEqual(await actions.askTopic('th/1'), { sessionId: 'topic-1' })
    assert.deepEqual(await actions.resolveSuggestion('sg/1', false), { revision: 2 })
    assert.deepEqual(await actions.revise(5, 'new text'), { revision: 3 })
    assert.equal(await actions.confirm(3), undefined)

    assert.deepEqual(calls.map((call) => call.url), [
      '/api/cowork/documents/doc%2F1/annotations',
      '/api/cowork/annotations/th%2F1/replies',
      '/api/cowork/annotations/th%2F1/resolve',
      '/api/cowork/annotations/th%2F1/ask',
      '/api/cowork/suggestions/sg%2F1/resolve',
      '/api/cowork/documents/doc%2F1/revise',
      '/api/cowork/documents/doc%2F1/confirm',
    ])
    for (const call of calls) {
      assert.equal(call.init.method, 'POST')
      assert.equal(call.init.credentials, 'same-origin')
      assert.equal(call.init.cache, 'no-store')
      assert.equal(call.init.headers['content-type'], 'application/json')
    }
    assert.deepEqual(calls[0].body, { sessionId: 'session 1', anchor: ANCHOR, body: 'body' })
    assert.equal('attachments' in calls[0].body, false)
    assert.deepEqual(calls[1].body, { sessionId: 'session 1', body: 'reply' })
    assert.equal('attachments' in calls[1].body, false)
    assert.deepEqual(calls[2].body, { sessionId: 'session 1', resolved: true })
    assert.deepEqual(calls[3].body, { sessionId: 'session 1' })
    assert.deepEqual(calls[4].body, { sessionId: 'session 1', accept: false })
    assert.deepEqual(calls[5].body, { sessionId: 'session 1', baseRevision: 5, text: 'new text' })
    assert.deepEqual(calls[6].body, { sessionId: 'session 1', revision: 3 })
  })
  assert.equal(changed, 7)
})

test('attachments ride along only when provided', async () => {
  let changed = 0
  const actions = createDocumentActions({
    sessionId: 's1',
    documentId: 'd1',
    onChanged: () => {
      changed += 1
    },
  })
  const responses = [
    responseOf(200, { threadId: 'th1' }),
    responseOf(200, { commentId: 'c1' }),
  ]
  await withFetch(responses, async (calls) => {
    await actions.addAnnotation(ANCHOR, 'body', [ATTACHMENT])
    await actions.reply('th1', 'reply', [ATTACHMENT])
    assert.deepEqual(calls[0].body.attachments, [ATTACHMENT])
    assert.deepEqual(calls[1].body.attachments, [ATTACHMENT])
  })
  assert.equal(changed, 2)
})

test('uploadAttachment posts base64 bytes and returns the attachment reference without onChanged', async () => {
  let changed = 0
  const actions = createDocumentActions({
    sessionId: 's1',
    documentId: 'doc/1',
    onChanged: () => {
      changed += 1
    },
  })
  const uploaded = { name: 'hi.txt', mediaType: 'text/plain', size: 2, url: '/api/cowork/att' }
  const binary = { name: 'bin.bin', mediaType: 'image/png', size: 2, url: '/api/cowork/bin' }
  const responses = [
    responseOf(200, { ok: true, attachment: uploaded }),
    responseOf(200, { ok: true, attachment: binary }),
  ]
  await withFetch(responses, async (calls) => {
    const first = new File([new Uint8Array([104, 105])], 'hi.txt')
    assert.deepEqual(await actions.uploadAttachment(first), uploaded)
    assert.deepEqual(calls[0].body, {
      sessionId: 's1',
      name: 'hi.txt',
      mediaType: 'text/plain',
      dataBase64: 'aGk=',
    })

    const second = new File([new Uint8Array([0, 255])], 'bin.bin', { type: 'image/png' })
    assert.deepEqual(await actions.uploadAttachment(second), binary)
    assert.equal(calls[1].body.mediaType, 'image/png')
    assert.equal(calls[1].body.dataBase64, 'AP8=')
    assert.equal(calls[1].url, '/api/cowork/documents/doc%2F1/attachments')
  })
  assert.equal(changed, 0)
})

test('malformed responses are internal errors carrying the route path and never report a change', async () => {
  let changed = 0
  const actions = createDocumentActions({
    sessionId: 's1',
    documentId: 'doc/1',
    onChanged: () => {
      changed += 1
    },
  })
  const cases = [
    ['addAnnotation', () => actions.addAnnotation(ANCHOR, 'b'), {}],
    ['reply', () => actions.reply('th1', 'b'), { commentId: '' }],
    ['resolveThread', () => actions.resolveThread('th1', true), { ok: false }],
    ['askTopic', () => actions.askTopic('th1'), { sessionId: 5 }],
    ['resolveSuggestion', () => actions.resolveSuggestion('sg1', true), { revision: '2' }],
    ['revise', () => actions.revise(1, 't'), { revision: 1.5 }],
    ['confirm', () => actions.confirm(1), {}],
  ]
  for (const [name, run, body] of cases) {
    await withFetch([responseOf(200, body)], async () => {
      await assert.rejects(run(), (error) => {
        assert.ok(error instanceof PanelApiError, name)
        assert.equal(error.code, 'internal', name)
        assert.match(error.message, /返回了无法识别的内容/, name)
        return true
      })
    })
  }

  const badUploads = [
    responseOf(200, { ok: true }),
    responseOf(200, { ok: true, attachment: { name: 'a', mediaType: '', size: -1, url: '' } }),
  ]
  await withFetch(badUploads, async () => {
    const file = new File([new Uint8Array([1])], 'a.txt')
    await assert.rejects(actions.uploadAttachment(file), (error) => error instanceof PanelApiError && error.code === 'internal')
    await assert.rejects(actions.uploadAttachment(file), (error) => error instanceof PanelApiError && error.code === 'internal')
  })
  assert.equal(changed, 0)
})

test('server error codes survive on writes and uploads; documentErrorText reuses the panel copy', async () => {
  let changed = 0
  const actions = createDocumentActions({
    sessionId: 's1',
    documentId: 'doc/1',
    onChanged: () => {
      changed += 1
    },
  })
  const stale = responseOf(409, { ok: false, error: { code: 'stale_revision', message: 'stale' } })
  const tooLarge = responseOf(413, { ok: false, error: { code: 'attachment/too-large', message: 'too big' } })
  await withFetch([stale], async () => {
    await assert.rejects(actions.revise(1, 't'), (error) => {
      assert.ok(error instanceof PanelApiError)
      assert.equal(error.code, 'stale_revision')
      return true
    })
  })
  await withFetch([tooLarge], async () => {
    const file = new File([new Uint8Array([1])], 'a.txt')
    await assert.rejects(actions.uploadAttachment(file), (error) => {
      assert.ok(error instanceof PanelApiError)
      assert.equal(error.code, 'attachment/too-large')
      return true
    })
  })
  assert.equal(changed, 0)

  assert.equal(documentErrorText(new PanelApiError('stale_revision', 'x')), '文档已被改动，请重新选择')
  assert.equal(documentErrorText(new Error('boom')), 'boom')
  assert.equal(documentErrorText('raw'), 'raw')
})
