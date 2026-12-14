/**
 * document 变异补齐（T-0071）：视图排序、附件大小边界、默认错误文案、askTopic 的元素 / 空评论分支、
 * 建议应用失败的拒绝、revise 的 actor、转换画布时的无扩展名路径。
 * 规则见 src/domains/document/document.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createDocumentCommands, DocumentError, EMPTY_DOCUMENTS, documentView, projectDocuments, serializeCanvasScene } = await import('../../../src/domains/document/index.ts')
const { COMMENT_ATTACHMENT_MAX_BYTES } = await import('../../../src/protocol/index.ts')

const AT = '2026-12-13T06:00:00.000Z'
const AT2 = '2026-12-13T07:00:00.000Z'

function item(overrides = {}) {
  return {
    documentId: 'W1',
    planId: 'P1',
    taskId: 'T1',
    title: '方案',
    path: 'docs/plan.md',
    kind: 'markdown',
    text: '# 方案\n苹果很好。\n',
    revision: 1,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  }
}

const rect = (id, version) => ({ id, version, type: 'rectangle' })
const scene = (...elements) => ({ elements, appState: {}, files: {} })

function thread(threadId, overrides = {}) {
  return {
    threadId,
    documentId: 'W1',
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

function suggestion(suggestionId       , createdAt       , overrides                      = {})             {
  return {
    suggestionId,
    documentId: 'W1',
    threadId: null,
    anchor: { revision: 1, quote: '苹果', prefix: '', suffix: '', startLine: 2, endLine: 2 },
    replacement: '香蕉',
    author: 'topic',
    rationale: '替换',
    status: 'open',
    createdAt,
    resolvedAt: null,
    ...overrides,
  }
}

function projection(overrides                              = {})                     {
  return {
    seq: 1,
    items: new Map([['W1', item()]]),
    threads: new Map(),
    suggestions: new Map(),
    elementSuggestions: new Map(),
    confirmations: new Map(),
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// documentView 排序
// ---------------------------------------------------------------------------

test('documentView：建议按 createdAt 升序，与插入顺序无关（倒序插入）', () => {
  const view = documentView(projection({
    suggestions: new Map([
      ['S2', suggestion('S2', AT2)],
      ['S1', suggestion('S1', AT)],
    ]),
  }), 'W1')
  assert.deepEqual(view?.suggestions.map((entry) => entry.suggestionId), ['S1', 'S2'])
})

test('documentView：建议按 createdAt 升序，已升序时保持（依赖负向比较）', () => {
  const view = documentView(projection({
    suggestions: new Map([
      ['S1', suggestion('S1', AT)],
      ['S2', suggestion('S2', AT2)],
    ]),
  }), 'W1')
  assert.deepEqual(view?.suggestions.map((entry) => entry.suggestionId), ['S1', 'S2'])
})

test('documentView：createdAt 相同的建议按插入顺序', () => {
  const view = documentView(projection({
    suggestions: new Map([
      ['S1', suggestion('S1', AT)],
      ['S2', suggestion('S2', AT)],
    ]),
  }), 'W1')
  assert.deepEqual(view?.suggestions.map((entry) => entry.suggestionId), ['S1', 'S2'])
})

test('documentView：createdAt 交错时仍是稳定升序', () => {
  const view = documentView(projection({
    suggestions: new Map([
      ['S3', suggestion('S3', AT2)],
      ['S1', suggestion('S1', AT)],
      ['S4', suggestion('S4', AT2)],
      ['S2', suggestion('S2', AT)],
    ]),
  }), 'W1')
  assert.deepEqual(view?.suggestions.map((entry) => entry.suggestionId), ['S1', 'S2', 'S3', 'S4'])
})

test('documentView：批注按 anchor.startLine 升序，anchor 为 null（元素批注）按 0 排最前', () => {
  const view = documentView(projection({
    threads: new Map([
      ['T2', thread('T2', { anchor: { revision: 1, quote: '苹果', prefix: '', suffix: '', startLine: 5, endLine: 5 } })],
      ['T1', thread('T1', { anchor: null, element: { elementId: 'r1', label: '方块', revision: 1 } })],
    ]),
  }), 'W1')
  assert.deepEqual(view?.threads.map((entry) => entry.threadId), ['T1', 'T2'])
})

test('DocumentError：没给 message 时用 code 当默认文案', () => {
  assert.equal(new DocumentError('unknown_item').message, 'unknown_item')
})

// ---------------------------------------------------------------------------
// 命令
// ---------------------------------------------------------------------------

async function world(items                    )                 {
  const ports = createMemoryPorts(AT)
  let threads = 0
  let comments = 0
  let suggestions = 0
  await ports.events.append(items.map((entry) => ({
    at: AT,
    projectId: 'proj',
    type: 'document.created'        ,
    actor: 'user'        ,
    payload: { item: entry },
  })))
  const w        = {
    ports,
    session: null,
    cmd: createDocumentCommands({
      projectId: 'proj',
      ports,
      newThreadId: () => `TH${++threads}`,
      newCommentId: () => `C${++comments}`,
      newSuggestionId: () => `SG${++suggestions}`,
      resolveSession: async () => w.session,
    }),
  }
  return w
}

async function rejectsCode(action                       , code       )                {
  await assert.rejects(action, (error        ) => error instanceof DocumentError && error.code === code)
}

const ANCHOR = { revision: 1, quote: '苹果', prefix: '', suffix: '', startLine: 2, endLine: 2 }
const FILE                         = { name: 'a.png', mediaType: 'image/png', size: 10, url: 'data:image/png;base64,AA==' }

test('附件大小下限：size 为 0 的附件照常接受', async () => {
  const w = await world([item()])
  const { threadId } = await w.cmd.addAnnotation({
    documentId: 'W1', anchor: ANCHOR, body: 'x', author: 'user', attachments: [{ ...FILE, size: 0 }],
  })
  assert.equal(threadId, 'TH1')
})

test('附件大小上限：正好等于上限的附件接受，超过才拒绝', async () => {
  const w = await world([item()])
  await w.cmd.addAnnotation({
    documentId: 'W1', anchor: ANCHOR, body: 'x', author: 'user',
    attachments: [{ ...FILE, size: COMMENT_ATTACHMENT_MAX_BYTES }],
  })
  await rejectsCode(
    () => w.cmd.addAnnotation({
      documentId: 'W1', anchor: ANCHOR, body: 'x', author: 'user',
      attachments: [{ ...FILE, size: COMMENT_ATTACHMENT_MAX_BYTES + 1 }],
    }),
    'bad_attachment',
 )
})

test('askTopic：没有附件时提示里不出现附件说明', async () => {
  const w = await world([item()])
  w.session = await w.ports.sessions.createTopicSession({ topicId: 'topic-1', title: 't', seed: 'seed' })
  const { threadId } = await w.cmd.addAnnotation({ documentId: 'W1', anchor: ANCHOR, body: '看这里', author: 'user' })
  await w.cmd.askTopic({ threadId })
  const inbox = w.ports.sessions.sessions.get('mem-session-1') .inbox
  assert.equal(
    inbox[inbox.length - 1] .text,
    '【批注】方案 第 2 行「苹果」：看这里\n请用 cowork_document 的 suggest 提交建议：只提建议，不要直接改文件。',
 )
})

test('askTopic：带附件时提示末尾列出附件名', async () => {
  const w = await world([item()])
  w.session = await w.ports.sessions.createTopicSession({ topicId: 'topic-1', title: 't', seed: 'seed' })
  const { threadId } = await w.cmd.addAnnotation({
    documentId: 'W1', anchor: ANCHOR, body: '看图', author: 'user', attachments: [FILE],
  })
  await w.cmd.askTopic({ threadId })
  const inbox = w.ports.sessions.sessions.get('mem-session-1') .inbox
  assert.equal(
    inbox[inbox.length - 1] .text,
    '【批注】方案 第 2 行「苹果」：看图（附件：a.png）\n请用 cowork_document 的 suggest 提交建议：只提建议，不要直接改文件。',
 )
})

test('askTopic：元素批注的 element 为 null、没有评论时用空串，不出现 undefined', async () => {
  const w = await world([item({ documentId: 'C', title: '白板', path: 'docs/c.excalidraw', kind: 'canvas', text: serializeCanvasScene(scene(rect('r1', 1))) })])
  w.session = await w.ports.sessions.createTopicSession({ topicId: 'topic-1', title: 't', seed: 'seed' })
  const bare = thread('TH-BARE', { documentId: 'C', anchor: null, element: null, comments: [] })
  await w.ports.events.append([{ at: AT, projectId: 'proj', type: 'annotation.added', actor: 'user', payload: { thread: bare } }])
  await w.cmd.askTopic({ threadId: 'TH-BARE' })
  const inbox = w.ports.sessions.sessions.get('mem-session-1') .inbox
  assert.equal(
    inbox[inbox.length - 1] .text,
    '【批注】白板 元素 「」：\n请用 cowork_document 的 suggest_elements 按元素提交建议：只提建议，不要直接改文件。',
 )
})

test('resolveSuggestion：接受文字建议时原文已不在文档里 → anchor_not_found', async () => {
  const w = await world([item()])
  await w.ports.events.append([{
    at: AT,
    projectId: 'proj',
    type: 'suggestion.proposed',
    actor: 'topic',
    payload: { suggestion: suggestion('SG1', AT, { anchor: { ...ANCHOR, quote: '香蕉' } }) },
  }])
  await rejectsCode(() => w.cmd.resolveSuggestion({ suggestionId: 'SG1', accept: true }), 'anchor_not_found')
})

test('resolveSuggestion：画布元素建议遇到无法解析的场景 → invalid_scene', async () => {
  const w = await world([item({ documentId: 'C', kind: 'canvas', path: 'docs/c.excalidraw', text: '不是 JSON' })])
  await w.ports.events.append([{
    at: AT,
    projectId: 'proj',
    type: 'suggestion.elements_proposed',
    actor: 'topic',
    payload: {
      suggestion: {
        suggestionId: 'SG1',
        documentId: 'C',
        threadId: null,
        changes: [{ elementId: 'r1', baseVersion: null, element: rect('r1', 1) }],
        author: 'topic',
        rationale: '加方块',
        status: 'open',
        createdAt: AT,
        resolvedAt: null,
      },
    },
  }])
  await rejectsCode(() => w.cmd.resolveSuggestion({ suggestionId: 'SG1', accept: true }), 'invalid_scene')
})

test('resolveSuggestion：画布元素建议应用被拒 → 用元素修改的错误码', async () => {
  const w = await world([item({ documentId: 'C', kind: 'canvas', path: 'docs/c.excalidraw', text: serializeCanvasScene(scene(rect('r1', 1))) })])
  await w.ports.events.append([{
    at: AT,
    projectId: 'proj',
    type: 'suggestion.elements_proposed',
    actor: 'topic',
    payload: {
      suggestion: {
        suggestionId: 'SG1',
        documentId: 'C',
        threadId: null,
        changes: [{ elementId: 'r1', baseVersion: 9, element: rect('r1', 9) }],
        author: 'topic',
        rationale: '改方块',
        status: 'open',
        createdAt: AT,
        resolvedAt: null,
      },
    },
  }])
  await rejectsCode(() => w.cmd.resolveSuggestion({ suggestionId: 'SG1', accept: true }), 'stale_element')
})

test('revise：source 为 topic 时事件 actor 是 topic', async () => {
  const w = await world([item()])
  await w.cmd.revise({ documentId: 'W1', baseRevision: 1, text: '# 方案\n苹果很好。\n更好。\n', source: 'topic' })
  const events = await w.ports.events.read()
  const revised = events.filter((event            ) => event.type === 'document.revised')
  assert.equal(revised.at(-1)?.actor, 'topic')
})

test('proposeElements：场景无法解析 → invalid_scene', async () => {
  const w = await world([item({ documentId: 'C', kind: 'canvas', path: 'docs/c.excalidraw', text: '不是 JSON' })])
  await rejectsCode(
    () => w.cmd.proposeElements({
      documentId: 'C',
      changes: [{ elementId: 'r1', baseVersion: null, element: rect('r1', 1) }],
      author: 'topic',
      threadId: null,
      rationale: '加方块',
    }),
    'invalid_scene',
 )
})

test('convertToCanvas：源路径没有扩展名时整个路径加 .excalidraw，不截掉最后一个字符', async () => {
  const w = await world([item({ documentId: 'D', kind: 'diagram', path: 'README', text: 'flowchart TD\n  A[开始]\n' })])
  const result = await w.cmd.convertToCanvas({ documentId: 'D', baseRevision: 1, text: serializeCanvasScene(scene(rect('r1', 1))) })
  const projectionAfter = documentView(projectDocuments(EMPTY_DOCUMENTS, await w.ports.events.read()), result.documentId)
  assert.equal(projectionAfter?.item.path, 'README.excalidraw')
})
