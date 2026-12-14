/**
 * document-projection 变异补齐（T-0071）：版本错误文案、画布 / 文字批注重定位的文档过滤、
 * 建议重定位不是 stale 时保持 open、元素建议必须挂在存在的工作项上。
 * 规则见 src/domains/document/document-projection.ts 文件头与 document.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { projectDocuments, EMPTY_DOCUMENTS, serializeCanvasScene } = await import('../../../src/domains/document/index.ts')

const AT = '2026-12-13T06:00:00.000Z'
const AT2 = '2026-12-13T07:00:00.000Z'

function item(documentId, overrides = {}) {
  return {
    documentId,
    planId: 'P1',
    taskId: 'T1',
    title: documentId,
    path: `docs/${documentId}`,
    kind: 'markdown',
    text: '# 方案\n苹果很好。\n',
    revision: 1,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  }
}

const rect = (id       , version       )                => ({ id, version, type: 'rectangle' })
const scene = (...elements                )              => ({ elements, appState: {}, files: {} })

function thread(threadId       , documentId       , overrides                            = {})                   {
  return {
    threadId,
    documentId,
    anchor: { revision: 1, quote: '苹果', prefix: '', suffix: '', startLine: 2, endLine: 2 },
    element: null,
    anchorStatus: 'exact',
    comments: [{ commentId: `C-${threadId}`, author: 'user', body: '正文', createdAt: AT }],
    resolved: false,
    askedAt: null,
    askedSessionId: null,
    createdAt: AT,
    ...overrides,
  }
}

let seq = 0
function created(at       , value         )              {
  return { seq: ++seq, at, projectId: 'proj', type: 'document.created', actor: 'user', payload: { item: value } }
}
function added(at       , value                 )              {
  return { seq: ++seq, at, projectId: 'proj', type: 'annotation.added', actor: 'user', payload: { thread: value } }
}
function revised(at       , documentId       , revision       , text       )              {
  return { seq: ++seq, at, projectId: 'proj', type: 'document.revised', actor: 'user', payload: { documentId, revision, text, source: 'user' } }
}

function project(events                       )                     {
  return projectDocuments(EMPTY_DOCUMENTS, events)
}

test('document.revised：版本错误文案里的期望版本是当前 +1', () => {
  seq = 0
  assert.throws(
    () => project([created(AT, item('A')), revised(AT2, 'A', 3, '新文本')]),
    /工作项版本必须是 2，不是 3/,
 )
})

test('画布重定位：只动本文档的批注，别的画布文档的批注版本与状态不变', () => {
  seq = 0
  const canvas = (id       , elementId       )           => item(id, {
    kind: 'canvas',
    path: `docs/${id}.excalidraw`,
    text: serializeCanvasScene(scene(rect(elementId, 1))),
  })
  const otherThread = thread('TB', 'B', {
    anchor: null,
    element: { elementId: 'b1', label: 'B', revision: 1 },
    anchorStatus: 'exact',
  })
  const state = project([
    created(AT, canvas('A', 'a1')),
    created(AT, canvas('B', 'b1')),
    added(AT, otherThread),
    revised(AT2, 'A', 2, serializeCanvasScene(scene(rect('a1', 2)))),
  ])
  assert.deepEqual(state.threads.get('TB'), otherThread)
})

test('文字重定位：只动本文档的批注，别的文档的批注不动', () => {
  seq = 0
  const otherThread = thread('TB', 'B')
  const state = project([
    created(AT, item('A')),
    created(AT, item('B')),
    added(AT, otherThread),
    revised(AT2, 'A', 2, '# 方案\n苹果很好。\n改一行。\n'),
  ])
  assert.deepEqual(state.threads.get('TB'), otherThread)
})

test('文字建议重定位：原文还在时保持 open 并更新锚点版本', () => {
  seq = 0
  const suggestion             = {
    suggestionId: 'SG1',
    documentId: 'A',
    threadId: null,
    anchor: { revision: 1, quote: '苹果', prefix: '', suffix: '', startLine: 2, endLine: 2 },
    replacement: '香蕉',
    author: 'topic',
    rationale: '替换',
    status: 'open',
    createdAt: AT,
    resolvedAt: null,
  }
  const state = project([
    created(AT, item('A')),
    { seq: ++seq, at: AT, projectId: 'proj', type: 'suggestion.proposed', actor: 'topic', payload: { suggestion } }              ,
    revised(AT2, 'A', 2, '# 方案\n苹果很好。\n改一行。\n'),
  ])
  const after = state.suggestions.get('SG1')
  assert.equal(after?.status, 'open')
  assert.equal(after?.resolvedAt, null)
  assert.equal(after?.anchor.revision, 2)
  assert.equal(after?.anchor.quote, '苹果')
})

test('元素建议：工作项不存在时投影报错', () => {
  seq = 0
  assert.throws(
    () => project([{
      seq: ++seq,
      at: AT,
      projectId: 'proj',
      type: 'suggestion.elements_proposed',
      actor: 'topic',
      payload: {
        suggestion: {
          suggestionId: 'SG1',
          documentId: 'missing',
          threadId: null,
          changes: [{ elementId: 'r1', baseVersion: null, element: rect('r1', 1) }],
          author: 'topic',
          rationale: '加方块',
          status: 'open',
          createdAt: AT,
          resolvedAt: null,
        },
      },
    }               ]),
    /工作项不存在：missing/,
 )
})
