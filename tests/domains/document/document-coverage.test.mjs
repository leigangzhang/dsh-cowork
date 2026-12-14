/** 工作项命令覆盖补齐（T-0068）：画布三方合并的基准版本来自历史修订；基准缺失时拒绝。 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { DocumentError, EMPTY_DOCUMENTS, createDocumentCommands, documentView, projectDocuments, serializeCanvasScene } = await import('../../../src/domains/document/index.ts')

const AT = '2026-12-05T06:00:00.000Z'
const rect = (id, version, x = 0) => ({ id, version, type: 'rectangle', x })
const scene = (...elements) => ({ elements, appState: {}, files: {} })

function item(documentId, revision, text) {
  return {
    documentId,
    planId: null,
    taskId: null,
    title: '白板',
    path: `docs/${documentId}.excalidraw`,
    kind: 'canvas',
    text,
    revision,
    createdAt: AT,
    updatedAt: AT,
  }
}

async function world(items                    )                                                         {
  const ports = createMemoryPorts(AT)
  let threads = 0
  let comments = 0
  let suggestions = 0
  await ports.events.append(items.map((entry) => ({
    at: AT,
    projectId: 'proj',
    type: 'document.created'        ,
    actor: 'topic'        ,
    payload: { item: entry },
  })))
  const cmd = createDocumentCommands({
    projectId: 'proj',
    ports,
    newThreadId: () => `TH${++threads}`,
    newCommentId: () => `C${++comments}`,
    newSuggestionId: () => `SG${++suggestions}`,
    resolveSession: async () => null,
  })
  return { ports, cmd }
}

test('reviseCanvas：基准版本是历史修订 → 按元素三方合并，冲突抬版本', async () => {
  const { ports, cmd } = await world([item('C', 1, serializeCanvasScene(scene(rect('a', 1))))])
  assert.deepEqual(
    await cmd.reviseCanvas({ documentId: 'C', baseRevision: 1, text: serializeCanvasScene(scene(rect('a', 2, 10))) }),
    { revision: 2, mergedFrom: null, conflicts: [] },
 )
  assert.deepEqual(
    await cmd.reviseCanvas({ documentId: 'C', baseRevision: 2, text: serializeCanvasScene(scene(rect('a', 3, 20))) }),
    { revision: 3, mergedFrom: null, conflicts: [] },
 )

  // 用户在 r2 上把 a 挪到 30（version 3），主题在 r3 上把 a 挪到 20（version 3）。
  const merged = await cmd.reviseCanvas({
    documentId: 'C',
    baseRevision: 2,
    text: serializeCanvasScene(scene(rect('a', 3, 30))),
  })
  assert.deepEqual(merged, { revision: 4, mergedFrom: 2, conflicts: ['a'] })
  const view = documentView(projectDocuments(EMPTY_DOCUMENTS, await ports.events.read()), 'C')
  assert.equal(view?.item.text, serializeCanvasScene(scene(rect('a', 4, 30))))
})

test('reviseCanvas：找不到 baseRevision 的历史文本 → invalid_scene，不写事件', async () => {
  const { ports, cmd } = await world([item('C', 2, serializeCanvasScene(scene(rect('a', 1))))])
  const head = await ports.events.head()
  await assert.rejects(
    cmd.reviseCanvas({ documentId: 'C', baseRevision: 1, text: serializeCanvasScene(scene(rect('a', 5))) }),
    (error        ) => error instanceof DocumentError && error.code === 'invalid_scene',
 )
  assert.equal(await ports.events.head(), head)
})
