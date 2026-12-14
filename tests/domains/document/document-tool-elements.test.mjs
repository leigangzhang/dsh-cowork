/**
 * cowork_document 的 suggest_elements（P6，模块 document-tool-elements）。规则正文见 src/domains/document/document-tool.ts 文件头第 5 条。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { anchorFromRange, createDocumentCommands, EMPTY_DOCUMENTS, handleDocumentTool, projectDocuments, serializeCanvasScene } = await import('../../../src/domains/document/index.ts')
const { EMPTY_PROJECTION, projectEvents } = await import('../../../src/domains/plan/index.ts')
const { DOCUMENT_ELEMENT_CHANGES_MAX } = await import('../../../src/protocol/index.ts')
const { feature, plan, task } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('../plan/pending.mjs')

const opts = ruleOptions('document-tool-elements')
const START = '2026-12-05T06:00:00.000Z'

const rect = (id, version, x = 0) => ({ id, version, type: 'rectangle', x })
/** 函数而不是常量：模块未实现时不能在加载阶段抛错。 */
const canvas = () => serializeCanvasScene({ elements: [rect('r1', 1), rect('r2', 3)], appState: {}, files: {} })
const MD = '# 方案\n\n苹果。\n'

function doc(documentId, taskId, kind, text) {
  return {
    documentId,
    planId: taskId === null ? null : 'P1',
    taskId,
    title: '白板',
    path: `docs/${documentId}`,
    kind,
    text,
    revision: 1,
    createdAt: START,
    updatedAt: START,
  }
}

const TOPIC_A             = { role: 'topic', sessionId: 's-1', delegationDepth: 0, topicId: 'topic-a' }
const TOPIC_B             = { role: 'topic', sessionId: 's-2', delegationDepth: 0, topicId: 'topic-b' }

/** C1：任务 T1（Feature A → topic-a）的画布；C2：没有任务的画布；M1：任务 T1 的 markdown。 */
async function setup()                                                          {
  const ports = createMemoryPorts(START)
  const ev = (type                       , payload        )                 =>
    ({ at: START, projectId: 'proj', type, actor: 'plugin', payload })
  await ports.events.append([
    ev('plan.created', { plan: plan(), features: [feature('A', { topicId: 'topic-a' })], tasks: [task('T1', 'A', { status: 'done' })] }),
    ev('document.created', { item: doc('C1', 'T1', 'canvas', canvas()) }),
    ev('document.created', { item: doc('C2', null, 'canvas', canvas()) }),
    ev('document.created', { item: doc('M1', 'T1', 'markdown', MD) }),
  ])
  let s = 0
  const commands = createDocumentCommands({
    projectId: 'proj',
    ports,
    newThreadId: () => 'H-new',
    newCommentId: () => 'C-new',
    newSuggestionId: () => `S${++s}`,
    resolveSession: async () => null,
  })
  const deps                   = {
    commands,
    documents: async () => projectDocuments(EMPTY_DOCUMENTS, await ports.events.read()),
    plans: async () => projectEvents(EMPTY_PROJECTION, await ports.events.read()),
  }
  return { ports, deps }
}

const MOVE_R1                = { elementId: 'r1', baseVersion: 1, element: rect('r1', 1, 40) }
const DROP_R2                = { elementId: 'r2', baseVersion: 3, element: null }

const params = (documentId       , changes                         , threadId                = null) =>
  ({ action: 'suggest_elements', documentId, changes, rationale: '对齐', threadId })

test('suggest_elements：门禁同其他动作', opts, async () => {
  const { ports, deps } = await setup()
  const before = (await ports.events.read()).length
  const result = await handleDocumentTool({ ...TOPIC_A, delegationDepth: 1 }, params('C1', [MOVE_R1]), deps)
  assert.deepEqual(result, { ok: false, results: [], summary: '无权调用 cowork_document' })
  assert.equal((await ports.events.read()).length, before)
})

test('suggest_elements：绑定 Feature 的主题提交一条按元素建议', opts, async () => {
  const { deps } = await setup()
  const result = await handleDocumentTool(TOPIC_A, params('C1', [MOVE_R1, DROP_R2]), deps)
  assert.deepEqual(result, {
    ok: true,
    results: [{ index: 0, id: 'S1', error: null }],
    summary: '已提交按元素建议（2 处修改），等用户在画布上处理。',
  })
  const s1 = (await deps.documents()).elementSuggestions.get('S1')
  assert.equal(s1?.author, 'topic')
  assert.equal(s1?.rationale, '对齐')
  assert.deepEqual(s1?.changes, [MOVE_R1, DROP_R2])
})

test('suggest_elements：不存在、没有权限、超量都不写事件', opts, async () => {
  const { ports, deps } = await setup()
  const before = (await ports.events.read()).length
  assert.deepEqual(await handleDocumentTool(TOPIC_A, params('nope', [MOVE_R1]), deps), {
    ok: false,
    results: [{ index: 0, id: null, error: 'unknown_item' }],
    summary: '工作项不存在：nope',
  })
  assert.deepEqual(await handleDocumentTool(TOPIC_B, params('C1', [MOVE_R1]), deps), {
    ok: false,
    results: [{ index: 0, id: null, error: 'not_permitted' }],
    summary: '无权修改工作项 C1',
  })
  // 没有任务、也没人投过批注的画布：谁都没有权限。
  assert.equal((await handleDocumentTool(TOPIC_A, params('C2', [MOVE_R1]), deps)).results[0]?.error, 'not_permitted')
  const many = Array.from({ length: DOCUMENT_ELEMENT_CHANGES_MAX + 1 }, (_, i)                => ({
    elementId: `n${i}`, baseVersion: null, element: rect(`n${i}`, 1),
  }))
  assert.deepEqual(await handleDocumentTool(TOPIC_A, params('C1', many), deps), {
    ok: false,
    results: [{ index: 0, id: null, error: 'too_many' }],
    summary: `一次最多 ${DOCUMENT_ELEMENT_CHANGES_MAX} 处元素修改`,
  })
  assert.equal((await ports.events.read()).length, before)
})

test('suggest_elements：命令拒绝时回错误码', opts, async () => {
  const { deps } = await setup()
  const stale                = { elementId: 'r2', baseVersion: 1, element: null }
  assert.deepEqual(await handleDocumentTool(TOPIC_A, params('C1', [stale]), deps), {
    ok: false,
    results: [{ index: 0, id: null, error: 'stale_element' }],
    summary: '建议被拒：stale_element',
  })
  assert.equal((await handleDocumentTool(TOPIC_A, params('M1', [MOVE_R1]), deps)).results[0]?.error, 'wrong_kind')
  assert.equal((await handleDocumentTool(TOPIC_A, params('C1', []), deps)).results[0]?.error, 'no_change')
  assert.equal((await handleDocumentTool(TOPIC_A, params('C1', [MOVE_R1], 'H9'), deps)).results[0]?.error, 'unknown_thread')
})

test('suggest 对画布逐条记 wrong_kind', opts, async () => {
  const { deps } = await setup()
  const anchor = anchorFromRange(canvas(), 0, 1, 1)
  const result = await handleDocumentTool(
    TOPIC_A,
    { action: 'suggest', documentId: 'C1', suggestions: [{ anchor, replacement: 'x', rationale: '', threadId: null }] },
    deps,
 )
  assert.deepEqual(result.results, [{ index: 0, id: null, error: 'wrong_kind' }])
  assert.equal(result.ok, false)
})
