/**
 * 图表转为画布（P7，协议 1.1.0，模块 document-convert）。规则正文见 src/domains/document/document.ts 文件头第六条。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createDocumentCommands, EMPTY_DOCUMENTS, parseCanvasScene, projectDocuments, serializeCanvasScene, DocumentError } = await import('../../../src/domains/document/index.ts')

const { ruleOptions } = await import('../plan/pending.mjs')

const opts = ruleOptions('document-convert')
const T0 = Date.parse('2026-12-06T06:00:00.000Z')
const at = (min) => new Date(T0 + min * 60_000).toISOString()

const DIAGRAM = {
  documentId: 'W2',
  planId: 'P1',
  taskId: 'T3',
  title: '推送流程',
  path: 'docs/flow.mmd',
  kind: 'diagram',
  text: 'flowchart LR\n  A --> B\n',
  revision: 2,
  createdAt: at(0),
  updatedAt: at(1),
}
const DOC = { ...DIAGRAM, documentId: 'W1', path: 'docs/plan.md', kind: 'markdown', text: '# 方案\n', revision: 1 }

const SCENE = JSON.stringify({
  type: 'excalidraw',
  version: 2,
  elements: [
    { id: 'a', type: 'rectangle', x: 0, y: 0, width: 100, height: 40, version: 1, versionNonce: 1, isDeleted: false },
  ],
  appState: {},
  files: {},
})

async function rejects(run, code) {
  await assert.rejects(run, (e) => e instanceof DocumentError && e.code === code, code)
}

async function setup(extra = []) {
  const ports = createMemoryPorts(at(10))
  await ports.events.append([DIAGRAM, DOC, ...extra].map((item) => (
    { at: at(0), projectId: 'proj', type: 'document.created', actor: 'topic', payload: { item } }
 )))
  const cmd = createDocumentCommands({
    projectId: 'proj',
    ports,
    newThreadId: () => 'TH',
    newCommentId: () => 'C',
    newSuggestionId: () => 'S',
    resolveSession: async () => null,
  })
  return { ports, cmd }
}

test('转为画布：拒绝顺序 unknown_item → wrong_kind → stale_revision → invalid_scene', opts, async () => {
  const { cmd, ports } = await setup()
  const head = await ports.events.head()
  await rejects(() => cmd.convertToCanvas({ documentId: 'nope', baseRevision: 2, text: SCENE }), 'unknown_item')
  await rejects(() => cmd.convertToCanvas({ documentId: 'W1', baseRevision: 1, text: SCENE }), 'wrong_kind')
  await rejects(() => cmd.convertToCanvas({ documentId: 'W2', baseRevision: 1, text: SCENE }), 'stale_revision')
  await rejects(() => cmd.convertToCanvas({ documentId: 'W2', baseRevision: 2, text: '{' }), 'invalid_scene')
  assert.equal(await ports.events.head(), head)
})

test('转为画布：建新 canvas 工作项，规范化场景，沿用计划与任务', opts, async () => {
  const { cmd, ports } = await setup()
  const head = await ports.events.head()
  const result = await cmd.convertToCanvas({ documentId: 'W2', baseRevision: 2, text: SCENE })
  assert.deepEqual(result, { documentId: 'W2-canvas' })
  const written = await ports.events.read(head)
  assert.equal(written.length, 1)
  assert.equal(written[0]?.type, 'document.created')
  assert.equal(written[0]?.actor, 'user')
  const scene = parseCanvasScene(SCENE)
  assert.ok(scene !== null)
  assert.deepEqual(written[0]?.payload, {
    item: {
      documentId: 'W2-canvas',
      planId: 'P1',
      taskId: 'T3',
      title: '推送流程（画布）',
      path: 'docs/flow.excalidraw',
      kind: 'canvas',
      text: serializeCanvasScene(scene),
      revision: 1,
      createdAt: at(10),
      updatedAt: at(10),
    },
  })
  assert.equal(ports.publisher.published.length, 1)
})

test('转为画布：id 与 path 被占用时各自加序号；路径没有扩展名时直接加', opts, async () => {
  const taken = { ...DIAGRAM, documentId: 'W2-canvas', path: 'other/x.excalidraw', kind: 'canvas', text: SCENE, revision: 1 }
  const pathTaken = { ...DIAGRAM, documentId: 'Z', path: 'docs/flow.excalidraw', kind: 'canvas', text: SCENE, revision: 1 }
  const bare = { ...DIAGRAM, documentId: 'W9', path: 'v1.d/flow', revision: 1 }
  const { cmd, ports } = await setup([taken, pathTaken, bare])
  assert.deepEqual(await cmd.convertToCanvas({ documentId: 'W2', baseRevision: 2, text: SCENE }), { documentId: 'W2-canvas-2' })
  assert.deepEqual(await cmd.convertToCanvas({ documentId: 'W2', baseRevision: 2, text: SCENE }), { documentId: 'W2-canvas-3' })
  assert.deepEqual(await cmd.convertToCanvas({ documentId: 'W9', baseRevision: 1, text: SCENE }), { documentId: 'W9-canvas' })
  const items = projectDocuments(EMPTY_DOCUMENTS, await ports.events.read()).items
  assert.equal(items.get('W2-canvas-2')?.path, 'docs/flow-2.excalidraw')
  assert.equal(items.get('W2-canvas-3')?.path, 'docs/flow-3.excalidraw')
  assert.equal(items.get('W9-canvas')?.path, 'v1.d/flow.excalidraw')
})
