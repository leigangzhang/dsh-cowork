import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import '../support/ts-hook.mjs'
import {
  MASTER,
  NOW,
  PROJECT_ID,
  appendDocument,
  get,
  planPanelFixture,
  post,
  servePanel,
  withSession,
} from '../support/plan-panel-fixtures.mjs'

const { serializeCanvasScene } = await import('../../src/domains/document/index.ts')
const { createPlanPanelApiContext } = await import('../../src/panel/plan-api-context.ts')

const ANCHOR = { quote: '苹果', prefix: '# 方案\n\n第一段：', suffix: '很好。\n', startLine: 3, endLine: 3, revision: 1 }
const DIAGRAM = 'flowchart TD\n  A[开始] --> B{判断}\n  B -->|是| C[结束]\n'
const CANVAS = () => serializeCanvasScene({
  elements: [
    { id: 'r1', version: 1, type: 'rectangle', x: 0 },
    { id: 'r2', version: 1, type: 'rectangle', x: 10 },
  ],
  appState: {},
  files: {},
})

async function withDoc(run, options = {}) {
  const fixture = await planPanelFixture()
  const server = await servePanel(fixture, options.server)
  try {
    return await run({ fixture, server })
  } finally {
    await server.close()
    await fixture.cleanup()
  }
}

async function seedDiagram(fixture) {
  return appendDocument(fixture, {
    documentId: 'doc-diagram',
    title: '流程图',
    path: 'docs/flow.mmd',
    kind: 'diagram',
    text: DIAGRAM,
  })
}

async function seedCanvas(fixture) {
  return appendDocument(fixture, {
    documentId: 'doc-canvas',
    title: '白板',
    path: 'docs/board.excalidraw',
    kind: 'canvas',
    text: CANVAS(),
  })
}

async function upload(fixture, server, documentId, bytes, name = 'file.bin', mediaType = 'application/octet-stream') {
  return server.json(`/api/cowork/documents/${documentId}/attachments`, post({
    sessionId: MASTER,
    name,
    mediaType,
    dataBase64: Buffer.from(bytes).toString('base64'),
  }))
}

test('annotation routes create, reply, resolve and validate anchors and bodies', async () => {
  await withDoc(async ({ fixture, server }) => {
    await appendDocument(fixture)
    const created = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER, anchor: ANCHOR, body: '  看这里  ',
    }))
    assert.equal(created.status, 200)
    const threadId = created.body.threadId
    assert.match(threadId, /^thread-/)

    const replied = await server.json(`/api/cowork/annotations/${threadId}/replies`, post({
      sessionId: MASTER, body: '已修改',
    }))
    assert.equal(replied.status, 200)
    assert.match(replied.body.commentId, /^comment-/)

    const resolved = await server.json(`/api/cowork/annotations/${threadId}/resolve`, post({
      sessionId: MASTER, resolved: true,
    }))
    assert.deepEqual(resolved.body, { ok: true })
    const badResolved = await server.json(`/api/cowork/annotations/${threadId}/resolve`, post({
      sessionId: MASTER, resolved: 'yes',
    }))
    assert.equal(badResolved.status, 400)

    const unknownThread = await server.json('/api/cowork/annotations/nope/replies', post({
      sessionId: MASTER, body: 'x',
    }))
    assert.equal(unknownThread.status, 404)
    assert.equal(unknownThread.body.error.code, 'unknown_thread')
    const unknownResolve = await server.json('/api/cowork/annotations/nope/resolve', post({
      sessionId: MASTER, resolved: true,
    }))
    assert.equal(unknownResolve.status, 404)
    const unknownAsk = await server.json('/api/cowork/annotations/nope/ask', post({ sessionId: MASTER }))
    assert.equal(unknownAsk.status, 404)

    const noBody = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER, anchor: ANCHOR,
    }))
    assert.equal(noBody.status, 400)
    const badAnchor = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER, anchor: 'nope', body: 'x',
    }))
    assert.equal(badAnchor.status, 400)
    const badAnchorFields = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER, anchor: { quote: 'a', prefix: '', suffix: '', startLine: '3', endLine: 3, revision: 1 }, body: 'x',
    }))
    assert.equal(badAnchorFields.status, 400)
    const stale = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER, anchor: { ...ANCHOR, revision: 9 }, body: 'x',
    }))
    assert.equal(stale.status, 409)
    assert.equal(stale.body.error.code, 'stale_revision')
    const empty = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER, anchor: ANCHOR, body: '   ',
    }))
    assert.equal(empty.status, 400)
    assert.equal(empty.body.error.code, 'empty_body')

    const badReplyBody = await server.json(`/api/cowork/annotations/${threadId}/replies`, post({
      sessionId: MASTER, body: 5,
    }))
    assert.equal(badReplyBody.status, 400)
  })
})

test('element annotations, suggestions, revise, confirm and canvas conversion', async () => {
  await withDoc(async ({ fixture, server }) => {
    await appendDocument(fixture)
    await seedDiagram(fixture)
    await seedCanvas(fixture)

    const element = await server.json('/api/cowork/documents/doc-diagram/element-annotations', post({
      sessionId: MASTER,
      element: { elementId: 'C', label: '随便', revision: 1 },
      body: '改成完成',
    }))
    assert.equal(element.status, 200)
    const badElement = await server.json('/api/cowork/documents/doc-diagram/element-annotations', post({
      sessionId: MASTER, element: { elementId: 'C', label: 'x', revision: 1 },
    }))
    assert.equal(badElement.status, 400)
    const wrongKind = await server.json('/api/cowork/documents/doc-1/element-annotations', post({
      sessionId: MASTER, element: { elementId: 'C', label: '', revision: 1 }, body: 'x',
    }))
    assert.equal(wrongKind.status, 400)
    assert.equal(wrongKind.body.error.code, 'wrong_kind')
    const badElementAnchor = await server.json('/api/cowork/documents/doc-diagram/element-annotations', post({
      sessionId: MASTER, element: { elementId: '', label: '', revision: 1 }, body: 'x',
    }))
    assert.equal(badElementAnchor.status, 400)

    // Suggestions: seed one open suggestion directly and resolve it both ways.
    const suggestion = (suggestionId, replacement) => ({
      suggestionId,
      documentId: 'doc-1',
      threadId: null,
      anchor: ANCHOR,
      replacement,
      author: 'topic',
      rationale: '',
      status: 'open',
      createdAt: NOW,
      resolvedAt: null,
    })
    await fixture.events.append([{
      at: NOW,
      projectId: PROJECT_ID,
      type: 'suggestion.proposed',
      actor: 'topic',
      payload: { suggestion: suggestion('s1', '香蕉') },
    }])
    const rejected = await server.json('/api/cowork/suggestions/s1/resolve', post({
      sessionId: MASTER, accept: false,
    }))
    assert.deepEqual(rejected.body, { revision: 1 })
    await fixture.events.append([{
      at: NOW,
      projectId: PROJECT_ID,
      type: 'suggestion.proposed',
      actor: 'topic',
      payload: { suggestion: suggestion('s2', '桃子') },
    }])
    const accepted = await server.json('/api/cowork/suggestions/s2/resolve', post({
      sessionId: MASTER, accept: true,
    }))
    assert.deepEqual(accepted.body, { revision: 2 })
    const badAccept = await server.json('/api/cowork/suggestions/s2/resolve', post({
      sessionId: MASTER, accept: 'yes',
    }))
    assert.equal(badAccept.status, 400)
    const unknownSuggestion = await server.json('/api/cowork/suggestions/nope/resolve', post({
      sessionId: MASTER, accept: true,
    }))
    assert.equal(unknownSuggestion.status, 404)
    assert.equal(unknownSuggestion.body.error.code, 'unknown_suggestion')

    const revised = await server.json('/api/cowork/documents/doc-1/revise', post({
      sessionId: MASTER, baseRevision: 2, text: '# 方案\n\n改动后。\n',
    }))
    assert.deepEqual(revised.body, { revision: 3 })
    const noChange = await server.json('/api/cowork/documents/doc-1/revise', post({
      sessionId: MASTER, baseRevision: 3, text: '# 方案\n\n改动后。\n',
    }))
    assert.equal(noChange.status, 409)
    assert.equal(noChange.body.error.code, 'no_change')
    const staleRev = await server.json('/api/cowork/documents/doc-1/revise', post({
      sessionId: MASTER, baseRevision: 1, text: 'x',
    }))
    assert.equal(staleRev.status, 409)
    const badBase = await server.json('/api/cowork/documents/doc-1/revise', post({
      sessionId: MASTER, baseRevision: '3', text: 'x',
    }))
    assert.equal(badBase.status, 400)
    const badText = await server.json('/api/cowork/documents/doc-1/revise', post({
      sessionId: MASTER, baseRevision: 3, text: 5,
    }))
    assert.equal(badText.status, 400)
    const unknownDoc = await server.json('/api/cowork/documents/nope/revise', post({
      sessionId: MASTER, baseRevision: 1, text: 'x',
    }))
    assert.equal(unknownDoc.status, 404)

    const confirmed = await server.json('/api/cowork/documents/doc-1/confirm', post({
      sessionId: MASTER, revision: 3,
    }))
    assert.deepEqual(confirmed.body, { ok: true })
    const staleConfirm = await server.json('/api/cowork/documents/doc-1/confirm', post({
      sessionId: MASTER, revision: 1,
    }))
    assert.equal(staleConfirm.status, 409)
    const badRevision = await server.json('/api/cowork/documents/doc-1/confirm', post({
      sessionId: MASTER, revision: '3',
    }))
    assert.equal(badRevision.status, 400)

    const converted = await server.json('/api/cowork/documents/doc-diagram/convert-to-canvas', post({
      sessionId: MASTER, baseRevision: 1, text: CANVAS(),
    }))
    assert.equal(converted.status, 200)
    assert.equal(converted.body.documentId, 'doc-diagram-canvas')
    const convertWrongKind = await server.json('/api/cowork/documents/doc-1/convert-to-canvas', post({
      sessionId: MASTER, baseRevision: 3, text: CANVAS(),
    }))
    assert.equal(convertWrongKind.status, 400)
    assert.equal(convertWrongKind.body.error.code, 'wrong_kind')
    const convertBadBase = await server.json('/api/cowork/documents/doc-diagram/convert-to-canvas', post({
      sessionId: MASTER, baseRevision: '1', text: CANVAS(),
    }))
    assert.equal(convertBadBase.status, 400)

    const canvasSaved = await server.json('/api/cowork/documents/doc-canvas/revise-canvas', post({
      sessionId: MASTER, baseRevision: 1, text: CANVAS(),
    }))
    assert.equal(canvasSaved.status, 409)
    assert.equal(canvasSaved.body.error.code, 'no_change')
    const canvasChanged = serializeCanvasScene({
      elements: [{ id: 'r1', version: 2, type: 'rectangle', x: 99 }],
      appState: {},
      files: {},
    })
    const canvasRevised = await server.json('/api/cowork/documents/doc-canvas/revise-canvas', post({
      sessionId: MASTER, baseRevision: 1, text: canvasChanged,
    }))
    assert.equal(canvasRevised.status, 200)
    assert.equal(canvasRevised.body.revision, 2)
    assert.equal(canvasRevised.body.mergedFrom, null)
    const canvasWrongKind = await server.json('/api/cowork/documents/doc-1/revise-canvas', post({
      sessionId: MASTER, baseRevision: 1, text: CANVAS(),
    }))
    assert.equal(canvasWrongKind.status, 400)
    assert.equal(canvasWrongKind.body.error.code, 'wrong_kind')
    const canvasBadBase = await server.json('/api/cowork/documents/doc-canvas/revise-canvas', post({
      sessionId: MASTER, baseRevision: '1', text: CANVAS(),
    }))
    assert.equal(canvasBadBase.status, 400)
    const canvasBadText = await server.json('/api/cowork/documents/doc-canvas/revise-canvas', post({
      sessionId: MASTER, baseRevision: 2, text: 5,
    }))
    assert.equal(canvasBadText.status, 400)
  })
})

test('ask topic resolves the topic session and refuses without an assignment', async () => {
  await withDoc(async ({ fixture, server }) => {
    await appendDocument(fixture)
    const threadId = (await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER, anchor: ANCHOR, body: '请修改',
    }))).body.threadId
    const noSession = await server.json(`/api/cowork/annotations/${threadId}/ask`, post({ sessionId: MASTER }))
    assert.equal(noSession.status, 409)
    assert.equal(noSession.body.error.code, 'no_session')

    const sessionId = await fixture.sessions.createTopicSession({ topicId: 'topic-1', title: 't', seed: 's' })
    const secondSession = await fixture.sessions.createTopicSession({ topicId: 'topic-1', title: 't2', seed: 's2' })
    const reserved = (assignmentId) => ({
      assignmentId,
      taskId: 'T1',
      topicId: 'topic-1',
      sessionId: null,
      documentId: null,
      state: 'reserved',
      lockedPaths: [],
      reservedAt: NOW,
      dispatchedAt: null,
      startedAt: null,
      leaseUntil: null,
      deadlines: { dispatchToStartMinutes: 5, heartbeatMinutes: 15, startToDoneMinutes: 180, reportGraceMinutes: 10 },
      lastProgressAt: null,
      stalls: 0,
      resets: 0,
      tokensAtStart: null,
      tokensAtEnd: null,
      releasedAt: null,
    })
    await fixture.events.append([
      {
        at: NOW,
        projectId: PROJECT_ID,
        type: 'assignment.reserved',
        actor: 'master',
        payload: { assignment: reserved('a1') },
      },
      {
        at: NOW,
        projectId: PROJECT_ID,
        type: 'assignment.dispatched',
        actor: 'plugin',
        payload: { assignmentId: 'a1', topicId: 'topic-1', sessionId, route: 'create', sessionTokens: null },
      },
      {
        at: NOW,
        projectId: PROJECT_ID,
        type: 'assignment.reserved',
        actor: 'master',
        payload: { assignment: reserved('a2') },
      },
      {
        at: NOW,
        projectId: PROJECT_ID,
        type: 'assignment.dispatched',
        actor: 'plugin',
        payload: { assignmentId: 'a2', topicId: 'topic-1', sessionId: secondSession, route: 'reuse', sessionTokens: null },
      },
    ])
    const asked = await server.json(`/api/cowork/annotations/${threadId}/ask`, post({ sessionId: MASTER }))
    assert.equal(asked.status, 200)
    assert.deepEqual(asked.body, { sessionId: secondSession })
  })
})

test('studio asset routes register, update, remove, export and list the library', async () => {
  await withDoc(async ({ fixture, server }) => {
    await appendDocument(fixture)
    await seedDiagram(fixture)
    await seedCanvas(fixture)
    const added = await server.json('/api/cowork/studio/assets', post({
      sessionId: MASTER,
      asset: {
        role: 'input',
        source: 'link',
        title: '参考图',
        location: 'https://example.test/ref.png',
        sessionId: null,
        taskId: null,
      },
    }))
    assert.equal(added.status, 200)
    assert.match(added.body.assetId, /^asset-/)
    const addedBound = await server.json('/api/cowork/studio/assets', post({
      sessionId: MASTER,
      asset: {
        role: 'output',
        source: 'file',
        title: '产物',
        location: 'out/result.png',
        sessionId: 's1',
        taskId: 'T1',
      },
    }))
    assert.equal(addedBound.status, 200)

    const updated = await server.json(`/api/cowork/studio/assets/${added.body.assetId}/update`, post({
      sessionId: MASTER,
      changes: { role: 'output', title: '新标题', location: 'https://example.test/new.png' },
    }))
    assert.deepEqual(updated.body, { ok: true })
    const badChanges = await server.json(`/api/cowork/studio/assets/${added.body.assetId}/update`, post({
      sessionId: MASTER, changes: 'nope',
    }))
    assert.equal(badChanges.status, 400)
    const badRole = await server.json(`/api/cowork/studio/assets/${added.body.assetId}/update`, post({
      sessionId: MASTER, changes: { role: 'other', title: 'x', location: 'y' },
    }))
    assert.equal(badRole.status, 400)
    const missingFields = await server.json(`/api/cowork/studio/assets/${added.body.assetId}/update`, post({
      sessionId: MASTER, changes: { role: 'output', title: 'x' },
    }))
    assert.equal(missingFields.status, 400)
    const unknownAsset = await server.json('/api/cowork/studio/assets/nope/update', post({
      sessionId: MASTER, changes: { role: 'output', title: 'x', location: 'y' },
    }))
    assert.equal(unknownAsset.status, 404)
    assert.equal(unknownAsset.body.error.code, 'unknown_asset')

    const removed = await server.json(`/api/cowork/studio/assets/${addedBound.body.assetId}/remove`, post({
      sessionId: MASTER,
    }))
    assert.deepEqual(removed.body, { ok: true })
    const removedAgain = await server.json(`/api/cowork/studio/assets/${addedBound.body.assetId}/remove`, post({
      sessionId: MASTER,
    }))
    assert.equal(removedAgain.status, 404)

    const badAsset = await server.json('/api/cowork/studio/assets', post({
      sessionId: MASTER, asset: 'nope',
    }))
    assert.equal(badAsset.status, 400)
    const badSource = await server.json('/api/cowork/studio/assets', post({
      sessionId: MASTER,
      asset: { role: 'input', source: 'other', title: 'x', location: 'y', sessionId: null, taskId: null },
    }))
    assert.equal(badSource.status, 400)
    const missingLocation = await server.json('/api/cowork/studio/assets', post({
      sessionId: MASTER,
      asset: { role: 'input', source: 'link', title: 'x', sessionId: null, taskId: null },
    }))
    assert.equal(missingLocation.status, 400)
    const badSessionField = await server.json('/api/cowork/studio/assets', post({
      sessionId: MASTER,
      asset: { role: 'input', source: 'link', title: 'x', location: 'https://example.test/x.png', sessionId: 5, taskId: null },
    }))
    assert.equal(badSessionField.status, 400)

    const exported = await server.json('/api/cowork/documents/doc-diagram/export', post({
      sessionId: MASTER, format: 'svg',
    }))
    assert.equal(exported.status, 200)
    assert.match(exported.body.assetId, /^asset-/)
    const exportedRole = await server.json('/api/cowork/documents/doc-canvas/export', post({
      sessionId: MASTER, format: 'png', role: 'input',
    }))
    assert.equal(exportedRole.status, 200)
    const badFormat = await server.json('/api/cowork/documents/doc-diagram/export', post({
      sessionId: MASTER, format: 'pdf',
    }))
    assert.equal(badFormat.status, 400)
    assert.equal(badFormat.body.error.code, 'unsupported_format')
    const badRoleExport = await server.json('/api/cowork/documents/doc-diagram/export', post({
      sessionId: MASTER, format: 'svg', role: 'nope',
    }))
    assert.equal(badRoleExport.status, 400)
    const markdownExport = await server.json('/api/cowork/documents/doc-1/export', post({
      sessionId: MASTER, format: 'svg',
    }))
    assert.equal(markdownExport.status, 400)
    assert.equal(markdownExport.body.error.code, 'not_exportable')

    const library = await server.json(withSession('/api/cowork/studio/library'), get())
    assert.equal(library.status, 200)
    assert.ok(library.body.items.length >= 1)
    const studio = await server.json(withSession('/api/cowork/studio'), get())
    assert.equal(studio.status, 200)
    assert.ok(studio.body.entries.length >= 1)
  })
})

test('attachment upload limits, media types, inline rules and comment references', async () => {
  await withDoc(async ({ fixture, server }) => {
    await appendDocument(fixture)
    await appendDocument(fixture, {
      documentId: 'doc-2',
      title: '另一份',
      path: 'docs/other.md',
      text: '# Other\n',
    })
    const textUpload = await upload(fixture, server, 'doc-1', Buffer.from('hello 附件'), 'note.txt', 'text/plain')
    assert.equal(textUpload.status, 200)
    const textRead = await server.request(textUpload.body.attachment.url, get())
    assert.equal(textRead.headers.get('content-type'), 'text/plain; charset=utf-8')
    assert.match(textRead.headers.get('content-disposition'), /^attachment;/)
    const binaryUpload = await upload(fixture, server, 'doc-1', Uint8Array.from([0, 255, 1]), 'raw.bin')
    const binaryRead = await server.request(binaryUpload.body.attachment.url, get())
    assert.equal(binaryRead.headers.get('content-type'), 'application/octet-stream')
    assert.equal(binaryRead.headers.get('content-source'), null)

    // More than six attachments or an invalid URL is refused.
    const tooMany = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER,
      anchor: ANCHOR,
      body: 'many',
      attachments: Array.from({ length: 7 }, () => ({
        name: 'x.txt', mediaType: 'text/plain', size: 1, url: '/site/x.txt',
      })),
    }))
    assert.equal(tooMany.status, 400)
    assert.equal(tooMany.body.error.code, 'bad_attachment')
    const notArray = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER, anchor: ANCHOR, body: 'x', attachments: 'nope',
    }))
    assert.equal(notArray.status, 400)
    const badEntry = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER, anchor: ANCHOR, body: 'x', attachments: [{ name: 'x' }],
    }))
    assert.equal(badEntry.status, 400)

    // Pending uploads referenced by a comment are copied under the comment id
    // and the staged file is removed; the new URL is readable.
    const pending = textUpload.body.attachment
    const annotated = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER,
      anchor: ANCHOR,
      body: '带附件',
      attachments: [pending],
    }))
    assert.equal(annotated.status, 200)
    const view = await server.json(withSession('/api/cowork/documents/doc-1'), get())
    const stored = view.body.threads.at(-1).comments.at(-1).attachments[0]
    assert.equal(stored.size, Buffer.byteLength('hello 附件'))
    assert.equal(stored.url.startsWith('/api/cowork/documents/doc-1/attachments/'), true)
    const storedRead = await server.request(stored.url, get())
    assert.equal(storedRead.status, 200)
    assert.equal(await storedRead.text(), 'hello 附件')
    const pendingAfter = await server.request(pending.url, get())
    assert.equal(pendingAfter.status, 404, 'the staged upload is dropped after the comment commits')

    // A URL for another document is refused; an unrelated site path passes
    // through to the domain's URL rule.
    const anotherPending = await upload(fixture, server, 'doc-2', Buffer.from('other'), 'o.txt', 'text/plain')
    const crossDoc = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER,
      anchor: ANCHOR,
      body: '跨文档',
      attachments: [anotherPending.body.attachment],
    }))
    assert.equal(crossDoc.status, 400)
    assert.equal(crossDoc.body.error.code, 'bad_attachment')
    const badUrl = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER,
      anchor: ANCHOR,
      body: '外部',
      attachments: [{ name: 'x', mediaType: 'text/plain', size: 1, url: '//host/x' }],
    }))
    assert.equal(badUrl.status, 400)
    assert.equal(badUrl.body.error.code, 'bad_attachment', 'L5 F4: protocol-relative URLs are not site paths')
    const dataUrl = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER,
      anchor: ANCHOR,
      body: 'data url',
      attachments: [{ name: 'x.txt', mediaType: 'text/plain', size: 1, url: 'data:text/plain,hi' }],
    }))
    assert.equal(dataUrl.status, 200)
    const pathPassThrough = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER,
      anchor: ANCHOR,
      body: 'site path',
      attachments: [
        { name: 'a', mediaType: 'text/plain', size: 1, url: '/api/cowork/documents/doc-1/other' },
        { name: 'b', mediaType: 'text/plain', size: 1, url: '/api/cowork/documents/../../../evil' },
      ],
    }))
    assert.equal(pathPassThrough.status, 200)
    const missingPending = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER,
      anchor: ANCHOR,
      body: 'lost',
      attachments: [{
        name: 'x', mediaType: 'text/plain', size: 1,
        url: '/api/cowork/documents/doc-1/attachments/upload-missing-1?sessionId=x',
      }],
    }))
    assert.equal(missingPending.status, 400)
    assert.equal(missingPending.body.error.code, 'bad_attachment')

    // The upload route refuses an unsafe document id and an empty payload.
    await appendDocument(fixture, { documentId: 'bad..id', path: 'docs/bad.md', text: '# bad\n' })
    const badDocId = await upload(fixture, server, 'bad..id', Buffer.from('x'))
    assert.equal(badDocId.status, 400)
    assert.equal(badDocId.body.error.code, 'attachment/invalid')
    const emptyPayload = await server.json('/api/cowork/documents/doc-1/attachments', post({
      sessionId: MASTER, name: 'x', mediaType: 'text/plain', dataBase64: '',
    }))
    assert.equal(emptyPayload.status, 400)
    assert.equal(emptyPayload.body.error.code, 'request/invalid-body')

    // Reading a staged upload for a document that never owned it is a 404.
    const otherPending = await upload(fixture, server, 'doc-2', Buffer.from('y'), 'y.txt', 'text/plain')
    const otherId = otherPending.body.attachment.url.split('/').at(-1).split('?')[0]
    const wrongDocument = await server.json(withSession(`/api/cowork/documents/doc-1/attachments/${otherId}`), get())
    assert.equal(wrongDocument.status, 404)
    assert.equal(wrongDocument.body.error.code, 'attachment/not-found')
    const unreferenced = await server.json(withSession('/api/cowork/documents/doc-1/attachments/upload-unreferenced-1'), get())
    assert.equal(unreferenced.status, 404)
    const unreferencedFinal = await server.json(withSession('/api/cowork/documents/doc-1/attachments/comment-nope-1'), get())
    assert.equal(unreferencedFinal.status, 404)
    assert.equal(unreferencedFinal.body.error.code, 'attachment/not-found')
  })
})

test('attachment rollback keeps staged bytes on failure and logs cleanup errors', async () => {
  const fixture = await planPanelFixture()
  const real = fixture.attachments
  let throwRemove = false
  const wrapped = {
    save: (input) => real.save(input),
    read: (documentId, attachmentId) => real.read(documentId, attachmentId),
    remove: async (documentId, attachmentId) => {
      if (throwRemove) throw new Error('remove boom')
      return real.remove(documentId, attachmentId)
    },
  }
  const logs = []
  const server = await servePanel(fixture, { attachments: wrapped, log: (message) => logs.push(message) })
  try {
    await appendDocument(fixture)
    const pending = await upload(fixture, server, 'doc-1', Buffer.from('bytes'), 'a.txt', 'text/plain')
    const pendingUrl = pending.body.attachment.url

    // A stale revision fails the command after the copies were saved: the
    // copies roll back (even when remove throws) and the staged file stays.
    throwRemove = true
    const stale = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER,
      anchor: { ...ANCHOR, revision: 5 },
      body: 'stale',
      attachments: [pending.body.attachment],
    }))
    assert.equal(stale.status, 409)
    assert.equal(stale.body.error.code, 'stale_revision')
    const pendingStill = await server.request(pendingUrl, get())
    assert.equal(pendingStill.status, 200)

    // Two pending references where the second is missing: the first copy is
    // rolled back before the request fails.
    const missingSecond = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER,
      anchor: ANCHOR,
      body: 'two',
      attachments: [
        pending.body.attachment,
        { name: 'm', mediaType: 'text/plain', size: 1, url: '/api/cowork/documents/doc-1/attachments/upload-gone-1' },
      ],
    }))
    assert.equal(missingSecond.status, 400)

    // A committed comment removes the staged upload; a failing remove is logged.
    const committed = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER, anchor: ANCHOR, body: 'ok', attachments: [pending.body.attachment],
    }))
    assert.equal(committed.status, 200)
    assert.ok(logs.some((line) => line.includes('could not remove staged attachment')))
  } finally {
    await server.close()
    await fixture.cleanup()
  }
})

test('oversized staged bytes are rejected before they can be referenced', async () => {
  const fixture = await planPanelFixture()
  const server = await servePanel(fixture)
  try {
    await appendDocument(fixture)
    const dir = join(fixture.repoPath, '.dsh-cowork', 'attachments', 'doc-1')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'upload-big-1'), Buffer.alloc(2 * 1024 * 1024 + 1))
    const tooLarge = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER,
      anchor: ANCHOR,
      body: 'big',
      attachments: [{
        name: 'big.bin', mediaType: 'application/octet-stream', size: 1,
        url: '/api/cowork/documents/doc-1/attachments/upload-big-1',
      }],
    }))
    assert.equal(tooLarge.status, 413)
    assert.equal(tooLarge.body.error.code, 'attachment/too-large')
  } finally {
    await server.close()
    await fixture.cleanup()
  }
})

test('plan api context defaults heartbeat scheduling and exposes document commands', async () => {
  const fixture = await planPanelFixture()
  try {
    const context = createPlanPanelApiContext({
      runtime: fixture.runtime,
      listSessions: async () => ({ items: fixture.rows }),
      heartbeatMs: 10,
    })
    let fired = 0
    const stop = context.scheduleHeartbeat(() => { fired += 1 }, 10)
    await new Promise((resolve) => setTimeout(resolve, 30))
    stop()
    assert.ok(fired >= 1)
    assert.equal(context.projectId, PROJECT_ID)
    assert.equal(context.repoPath, fixture.repoPath)
    assert.equal(typeof context.createDocuments().addAnnotation, 'function')
    assert.equal(await context.resolveDocumentSession({
      documentId: 'd', planId: 'P1', taskId: 'T1', title: 't', path: 'p', kind: 'markdown', text: '', revision: 1, createdAt: NOW, updatedAt: NOW,
    }), null)
  } finally {
    await fixture.cleanup()
  }
})
