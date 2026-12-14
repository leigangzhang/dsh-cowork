/**
 * 工作项的图表与画布（P6，模块 document-canvas）。规则正文见 src/domains/document/document.ts 文件头第四条。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { anchorFromRange, createDocumentCommands, EMPTY_DOCUMENTS, projectDocuments, serializeCanvasScene, DocumentError, documentView } = await import('../../../src/domains/document/index.ts')

const { ruleOptions } = await import('../plan/pending.mjs')

const opts = ruleOptions('document-canvas')
const T0 = Date.parse('2026-12-05T06:00:00.000Z')
const at = (min) => new Date(T0 + min * 60_000).toISOString()

const MD = '# 方案\n\n苹果很好。\n'
const DIAGRAM = 'flowchart TD\n  A[开始] --> B{判断}\n  B -->|是| C[结束]\n'

const rect = (id, version, x = 0) => ({ id, version, type: 'rectangle', x })
const label = (id, version, body) => ({ id, version, type: 'text', text: body })
const scene = (...elements) => ({ elements, appState: {}, files: {} })
/** 函数而不是常量：模块未实现时不能在加载阶段抛错。 */
const canvas1 = () => serializeCanvasScene(scene(rect('r1', 1), label('t1', 2, '标题'), rect('r2', 1)))

function item(documentId, kind, text) {
  return {
    documentId,
    planId: 'P1',
    taskId: 'T1',
    title: kind === 'canvas' ? '白板' : kind === 'diagram' ? '流程' : '方案',
    path: `docs/${documentId}`,
    kind,
    text,
    revision: 1,
    createdAt: at(0),
    updatedAt: at(0),
  }
}

async function world()                 {
  const ports = createMemoryPorts(at(10))
  let threads = 0
  let comments = 0
  let suggestions = 0
  await ports.events.append([
    { at: at(0), projectId: 'proj', type: 'document.created', actor: 'topic', payload: { item: item('M', 'markdown', MD) } },
    { at: at(0), projectId: 'proj', type: 'document.created', actor: 'topic', payload: { item: item('D', 'diagram', DIAGRAM) } },
    { at: at(0), projectId: 'proj', type: 'document.created', actor: 'topic', payload: { item: item('C', 'canvas', canvas1()) } },
  ])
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
  w.session = await ports.sessions.createTopicSession({ topicId: 'topic-1', title: 't', seed: 'seed' })
  return w
}

async function newEvents(w      , run                       )                                  {
  const head = await w.ports.events.head()
  await run()
  return w.ports.events.read(head)
}

async function rejects(run                       , code                  )                {
  await assert.rejects(run, (e        ) => e instanceof DocumentError && e.code === code, code)
}

async function view(w      , id       )                                                        {
  const v = documentView(projectDocuments(EMPTY_DOCUMENTS, await w.ports.events.read()), id)
  assert.ok(v !== null)
  return v
}

async function currentText(w      , id       )                  {
  return (await view(w, id)).item.text
}

// ---------------------------------------------------------------------------
// 种类门禁
// ---------------------------------------------------------------------------

test('画布不接文字批注、文字建议和 revise；markdown 不接元素批注', opts, async () => {
  const w = await world()
  const anchor = anchorFromRange(canvas1(), 0, 1, 1)
  await rejects(() => w.cmd.addAnnotation({ documentId: 'C', anchor, body: 'x', author: 'user' }), 'wrong_kind')
  await rejects(
    () => w.cmd.propose({ documentId: 'C', anchor, replacement: 'y', author: 'topic', threadId: null, rationale: '' }),
    'wrong_kind',
 )
  await rejects(() => w.cmd.revise({ documentId: 'C', baseRevision: 1, text: '{}', source: 'user' }), 'wrong_kind')
  await rejects(
    () => w.cmd.addElementAnnotation({ documentId: 'M', element: { elementId: 'A', label: '', revision: 1 }, body: 'x', author: 'user' }),
    'wrong_kind',
 )
  // 种类检查排在 unknown_item 之后、empty_body 之前。
  await rejects(() => w.cmd.addAnnotation({ documentId: 'nope', anchor, body: '', author: 'user' }), 'unknown_item')
  await rejects(() => w.cmd.addAnnotation({ documentId: 'C', anchor, body: ' ', author: 'user' }), 'wrong_kind')
})

test('markdown 文字批注的 element 为 null', opts, async () => {
  const w = await world()
  const start = MD.indexOf('苹果')
  await w.cmd.addAnnotation({ documentId: 'M', anchor: anchorFromRange(MD, start, start + 2, 1), body: '换', author: 'user' })
  assert.equal((await view(w, 'M')).threads[0] .element, null)
})

// ---------------------------------------------------------------------------
// 图表：元素批注
// ---------------------------------------------------------------------------

test('图表：点节点批注 → 文字锚点取节点定义行，元素锚点取源码标签', opts, async () => {
  const w = await world()
  const events = await newEvents(w, () =>
    w.cmd.addElementAnnotation({ documentId: 'D', element: { elementId: 'C', label: '随便', revision: 1 }, body: ' 改成「完成」 ', author: 'user' }),
 )
  const line = 'B -->|是| C[结束]'
  const start = DIAGRAM.indexOf(line)
  assert.deepEqual(events.map((e) => [e.type, e.actor, e.payload]), [[
    'annotation.added',
    'user',
    {
      thread: {
        threadId: 'TH1',
        documentId: 'D',
        anchor: anchorFromRange(DIAGRAM, start, start + line.length, 1),
        element: { elementId: 'C', label: '结束', revision: 1 },
        anchorStatus: 'exact',
        comments: [{ commentId: 'C1', author: 'user', body: '改成「完成」', createdAt: at(10) }],
        resolved: false,
        askedAt: null,
        askedSessionId: null,
        createdAt: at(10),
      },
    },
  ]])
})

test('图表：元素批注的拒绝条件按顺序', opts, async () => {
  const w = await world()
  const el = (elementId       , revision = 1) => ({ elementId, label: '', revision })
  await rejects(() => w.cmd.addElementAnnotation({ documentId: 'nope', element: el('A'), body: 'x', author: 'user' }), 'unknown_item')
  await rejects(() => w.cmd.addElementAnnotation({ documentId: 'D', element: el('A'), body: '  ', author: 'user' }), 'empty_body')
  await rejects(() => w.cmd.addElementAnnotation({ documentId: 'D', element: el('A', 2), body: 'x', author: 'user' }), 'stale_revision')
  await rejects(() => w.cmd.addElementAnnotation({ documentId: 'D', element: el('Z'), body: 'x', author: 'user' }), 'anchor_not_found')
  // 连线用 Pele 去掉序号后的 id 也能批注。
  const { threadId } = await w.cmd.addElementAnnotation({ documentId: 'D', element: el('L_B_C'), body: 'x', author: 'user' })
  const thread = (await view(w, 'D')).threads.find((t) => t.threadId === threadId)
  assert.deepEqual(thread.element, { elementId: 'L_B_C', label: '是', revision: 1 })
  assert.equal(thread.anchor?.startLine, 3)
})

test('图表：改源码后元素批注随文字锚点重定位，element.revision 跟上；原文没了变 stale、element 不变', opts, async () => {
  const w = await world()
  const { threadId } = await w.cmd.addElementAnnotation({
    documentId: 'D', element: { elementId: 'C', label: '', revision: 1 }, body: 'x', author: 'user',
  })
  const moved = `%% 注释\n${DIAGRAM}`
  await w.cmd.revise({ documentId: 'D', baseRevision: 1, text: moved, source: 'user' })
  let t = (await view(w, 'D')).threads.find((x) => x.threadId === threadId)
  assert.equal(t.anchorStatus, 'moved')
  assert.equal(t.anchor?.startLine, 4)
  assert.deepEqual(t.element, { elementId: 'C', label: '结束', revision: 2 })

  await w.cmd.revise({ documentId: 'D', baseRevision: 2, text: 'flowchart TD\n  A --> B\n', source: 'user' })
  t = (await view(w, 'D')).threads.find((x) => x.threadId === threadId)
  assert.equal(t.anchorStatus, 'stale')
  assert.deepEqual(t.element, { elementId: 'C', label: '结束', revision: 2 })
})

test('图表：文字建议照常（改的是源码）', opts, async () => {
  const w = await world()
  const start = DIAGRAM.indexOf('结束')
  const { suggestionId } = await w.cmd.propose({
    documentId: 'D', anchor: anchorFromRange(DIAGRAM, start, start + 2, 1), replacement: '完成', author: 'topic', threadId: null, rationale: '',
  })
  await w.cmd.resolveSuggestion({ suggestionId, accept: true })
  assert.equal(await currentText(w, 'D'), DIAGRAM.replace('结束', '完成'))
})

// ---------------------------------------------------------------------------
// 画布：元素批注
// ---------------------------------------------------------------------------

test('画布：元素批注只有元素锚点；拒绝条件', opts, async () => {
  const w = await world()
  const events = await newEvents(w, () =>
    w.cmd.addElementAnnotation({ documentId: 'C', element: { elementId: 't1', label: '', revision: 1 }, body: '标题太长', author: 'user' }),
 )
  assert.equal(events.length, 1)
  const thread = (events[0] .payload                      ).thread
  assert.deepEqual(thread, {
    threadId: 'TH1',
    documentId: 'C',
    anchor: null,
    element: { elementId: 't1', label: '标题', revision: 1 },
    anchorStatus: 'exact',
    comments: [{ commentId: 'C1', author: 'user', body: '标题太长', createdAt: at(10) }],
    resolved: false,
    askedAt: null,
    askedSessionId: null,
    createdAt: at(10),
  })
  await rejects(
    () => w.cmd.addElementAnnotation({ documentId: 'C', element: { elementId: 'zz', label: '', revision: 1 }, body: 'x', author: 'user' }),
    'anchor_not_found',
 )
})

test('画布：场景不能解析时元素批注 invalid_scene', opts, async () => {
  const w = await world()
  await w.ports.events.append([{
    at: at(1), projectId: 'proj', type: 'document.created', actor: 'topic', payload: { item: item('X', 'canvas', 'oops') },
  }])
  await rejects(
    () => w.cmd.addElementAnnotation({ documentId: 'X', element: { elementId: 'r1', label: '', revision: 1 }, body: 'x', author: 'user' }),
    'invalid_scene',
 )
})

test('画布：让主题修改的提示按元素写，并指向 suggest_elements', opts, async () => {
  const w = await world()
  const { threadId } = await w.cmd.addElementAnnotation({
    documentId: 'C', element: { elementId: 't1', label: '', revision: 1 }, body: '换个\n标题', author: 'user',
  })
  await w.cmd.askTopic({ threadId })
  const inbox = w.ports.sessions.sessions.get('mem-session-1') .inbox
  assert.equal(
    inbox[inbox.length - 1] .text,
    '【批注】白板 元素 t1「标题」：换个\n标题\n请用 cowork_document 的 suggest_elements 按元素提交建议：只提建议，不要直接改文件。',
 )
})

// ---------------------------------------------------------------------------
// 画布：按元素建议
// ---------------------------------------------------------------------------

test('画布：提按元素建议写事件，视图里能看到', opts, async () => {
  const w = await world()
  const changes = [
    { elementId: 't1', baseVersion: 2, element: label('t1', 2, '新标题') },
    { elementId: 'r2', baseVersion: 1, element: null },
  ]
  const events = await newEvents(w, async () => {
    assert.deepEqual(
      await w.cmd.proposeElements({ documentId: 'C', changes, author: 'topic', threadId: null, rationale: '更短' }),
      { suggestionId: 'SG1' },
   )
  })
  const suggestion = {
    suggestionId: 'SG1',
    documentId: 'C',
    threadId: null,
    changes,
    author: 'topic',
    rationale: '更短',
    status: 'open',
    createdAt: at(10),
    resolvedAt: null,
  }
  assert.deepEqual(events.map((e) => [e.type, e.actor, e.payload]), [['suggestion.elements_proposed', 'topic', { suggestion }]])
  const v = await view(w, 'C')
  assert.deepEqual(v.elementSuggestions, [suggestion])
  assert.deepEqual(v.suggestions, [])
})

test('画布：按元素建议的拒绝条件按顺序', opts, async () => {
  const w = await world()
  const ok = [{ elementId: 'r1', baseVersion: 1, element: rect('r1', 1, 5) }]
  const base = { documentId: 'C', author: 'topic'        , threadId: null, rationale: '' }
  await rejects(() => w.cmd.proposeElements({ ...base, documentId: 'nope', changes: ok }), 'unknown_item')
  await rejects(() => w.cmd.proposeElements({ ...base, threadId: 'TH9', changes: ok }), 'unknown_thread')
  await rejects(() => w.cmd.proposeElements({ ...base, documentId: 'D', changes: ok }), 'wrong_kind')
  await rejects(() => w.cmd.proposeElements({ ...base, changes: [] }), 'no_change')
  await rejects(() => w.cmd.proposeElements({ ...base, changes: [{ elementId: 'r1', baseVersion: 3, element: rect('r1', 3) }] }), 'stale_element')
  await rejects(() => w.cmd.proposeElements({ ...base, changes: [{ elementId: 'r1', baseVersion: 1, element: rect('x', 1) }] }), 'invalid_element')
  await rejects(() => w.cmd.proposeElements({ ...base, changes: [...ok, ...ok] }), 'duplicate_element')
})

test('画布：接受按元素建议 → 先 resolved 再 revised，文本是规范化场景', opts, async () => {
  const w = await world()
  const { suggestionId } = await w.cmd.proposeElements({
    documentId: 'C',
    changes: [
      { elementId: 't1', baseVersion: 2, element: label('t1', 2, '新标题') },
      { elementId: 'n1', baseVersion: null, element: rect('n1', 1, 9) },
    ],
    author: 'topic',
    threadId: null,
    rationale: '',
  })
  const expected = serializeCanvasScene(scene(rect('r1', 1), label('t1', 3, '新标题'), rect('r2', 1), rect('n1', 1, 9)))
  const events = await newEvents(w, async () => {
    assert.deepEqual(await w.cmd.resolveSuggestion({ suggestionId, accept: true }), { revision: 2 })
  })
  assert.deepEqual(events.map((e) => [e.type, e.payload]), [
    ['suggestion.resolved', { suggestionId, status: 'accepted' }],
    ['document.revised', { documentId: 'C', revision: 2, text: expected, source: 'suggestion' }],
  ])
  const v = await view(w, 'C')
  assert.equal(v.elementSuggestions[0] .status, 'accepted')
  await rejects(() => w.cmd.resolveSuggestion({ suggestionId, accept: false }), 'not_open')
})

test('画布：拒绝按元素建议不改文档', opts, async () => {
  const w = await world()
  const { suggestionId } = await w.cmd.proposeElements({
    documentId: 'C', changes: [{ elementId: 'r2', baseVersion: 1, element: null }], author: 'topic', threadId: null, rationale: '',
  })
  assert.deepEqual(await w.cmd.resolveSuggestion({ suggestionId, accept: false }), { revision: 1 })
  assert.equal(await currentText(w, 'C'), canvas1())
  assert.equal((await view(w, 'C')).elementSuggestions[0] .status, 'rejected')
})

test('画布：改版后建议涉及的元素被改 → stale；不涉及的保持 open；批注跟着元素走', opts, async () => {
  const w = await world()
  const { threadId: onR2 } = await w.cmd.addElementAnnotation({
    documentId: 'C', element: { elementId: 'r2', label: '', revision: 1 }, body: 'x', author: 'user',
  })
  const { threadId: onT1 } = await w.cmd.addElementAnnotation({
    documentId: 'C', element: { elementId: 't1', label: '', revision: 1 }, body: 'y', author: 'user',
  })
  const { suggestionId: s1 } = await w.cmd.proposeElements({
    documentId: 'C', changes: [{ elementId: 'r1', baseVersion: 1, element: rect('r1', 1, 3) }], author: 'topic', threadId: null, rationale: '',
  })
  const { suggestionId: s2 } = await w.cmd.proposeElements({
    documentId: 'C', changes: [{ elementId: 't1', baseVersion: 2, element: label('t1', 2, '甲') }], author: 'topic', threadId: null, rationale: '',
  })
  // 用户删了 r2，把 t1 改成「乙」。
  const next = serializeCanvasScene(scene(rect('r1', 1), label('t1', 3, '乙')))
  assert.deepEqual(await w.cmd.reviseCanvas({ documentId: 'C', baseRevision: 1, text: next }), {
    revision: 2, mergedFrom: null, conflicts: [],
  })
  const v = await view(w, 'C')
  const byId = new Map(v.elementSuggestions.map((s) => [s.suggestionId, s]))
  assert.equal(byId.get(s1) .status, 'open')
  assert.equal(byId.get(s2) .status, 'stale')
  assert.equal(byId.get(s2) .resolvedAt, at(10))
  const threads = new Map(v.threads.map((t) => [t.threadId, t]))
  assert.equal(threads.get(onR2) .anchorStatus, 'stale')
  assert.deepEqual(threads.get(onR2) .element, { elementId: 'r2', label: '', revision: 1 })
  assert.equal(threads.get(onT1) .anchorStatus, 'exact')
  assert.deepEqual(threads.get(onT1) .element, { elementId: 't1', label: '乙', revision: 2 })
})

// ---------------------------------------------------------------------------
// 画布：保存与按元素合并
// ---------------------------------------------------------------------------

test('画布保存：版本是当前 → 规范化后写入；内容没变 → no_change；拒绝条件', opts, async () => {
  const w = await world()
  // 外来的 Excalidraw 输出（其他 source、带软删除元素）规范化后与当前相同 → no_change。
  const foreign = JSON.stringify({
    type: 'excalidraw', version: 2, source: 'https://excalidraw.com',
    elements: [rect('r1', 1), label('t1', 2, '标题'), rect('r2', 1), { ...rect('gone', 4), isDeleted: true }],
  })
  await rejects(() => w.cmd.reviseCanvas({ documentId: 'C', baseRevision: 1, text: foreign }), 'no_change')
  await rejects(() => w.cmd.reviseCanvas({ documentId: 'nope', baseRevision: 1, text: canvas1() }), 'unknown_item')
  await rejects(() => w.cmd.reviseCanvas({ documentId: 'D', baseRevision: 1, text: canvas1() }), 'wrong_kind')
  await rejects(() => w.cmd.reviseCanvas({ documentId: 'C', baseRevision: 2, text: canvas1() }), 'stale_revision')
  await rejects(() => w.cmd.reviseCanvas({ documentId: 'C', baseRevision: 0, text: canvas1() }), 'stale_revision')
  await rejects(() => w.cmd.reviseCanvas({ documentId: 'C', baseRevision: 1, text: 'nope' }), 'invalid_scene')

  const moved = JSON.stringify({ type: 'excalidraw', elements: [rect('r1', 2, 50)] })
  const events = await newEvents(w, async () => {
    assert.deepEqual(await w.cmd.reviseCanvas({ documentId: 'C', baseRevision: 1, text: moved }), {
      revision: 2, mergedFrom: null, conflicts: [],
    })
  })
  assert.deepEqual(events.map((e) => [e.type, e.actor, e.payload]), [[
    'document.revised',
    'user',
    { documentId: 'C', revision: 2, text: serializeCanvasScene(scene(rect('r1', 2, 50))), source: 'user' },
  ]])
})

test('画布保存：版本落后 → 以 baseRevision 的场景为基准按元素合并，不拒绝', opts, async () => {
  const w = await world()
  // 主题的建议被接受：t1 改成「新」（rev 2）。
  const { suggestionId } = await w.cmd.proposeElements({
    documentId: 'C', changes: [{ elementId: 't1', baseVersion: 2, element: label('t1', 2, '新') }], author: 'topic', threadId: null, rationale: '',
  })
  await w.cmd.resolveSuggestion({ suggestionId, accept: true })
  // 用户一直在 rev 1 上编辑：挪了 r1，加了 n1。
  const ours = serializeCanvasScene(scene(rect('r1', 2, 70), label('t1', 2, '标题'), rect('r2', 1), rect('n1', 1)))
  assert.deepEqual(await w.cmd.reviseCanvas({ documentId: 'C', baseRevision: 1, text: ours }), {
    revision: 3, mergedFrom: 1, conflicts: [],
  })
  assert.equal(
    await currentText(w, 'C'),
    serializeCanvasScene(scene(rect('r1', 2, 70), label('t1', 3, '新'), rect('r2', 1), rect('n1', 1))),
 )
})

test('画布保存：两边都改了同一元素 → 取用户这边，列进 conflicts', opts, async () => {
  const w = await world()
  const { suggestionId } = await w.cmd.proposeElements({
    documentId: 'C', changes: [{ elementId: 't1', baseVersion: 2, element: label('t1', 2, '主题版') }], author: 'topic', threadId: null, rationale: '',
  })
  await w.cmd.resolveSuggestion({ suggestionId, accept: true })
  const ours = serializeCanvasScene(scene(rect('r1', 1), label('t1', 3, '用户版'), rect('r2', 1)))
  assert.deepEqual(await w.cmd.reviseCanvas({ documentId: 'C', baseRevision: 1, text: ours }), {
    revision: 3, mergedFrom: 1, conflicts: ['t1'],
  })
  assert.equal(
    await currentText(w, 'C'),
    serializeCanvasScene(scene(rect('r1', 1), label('t1', 4, '用户版'), rect('r2', 1))),
 )
})

test('画布保存：合并结果与当前相同 → no_change', opts, async () => {
  const w = await world()
  const { suggestionId } = await w.cmd.proposeElements({
    documentId: 'C', changes: [{ elementId: 'r2', baseVersion: 1, element: null }], author: 'topic', threadId: null, rationale: '',
  })
  await w.cmd.resolveSuggestion({ suggestionId, accept: true })
  // 用户在 rev 1 上什么都没改就保存。
  await rejects(() => w.cmd.reviseCanvas({ documentId: 'C', baseRevision: 1, text: canvas1() }), 'no_change')
})
