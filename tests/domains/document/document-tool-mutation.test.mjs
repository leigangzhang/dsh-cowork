/**
 * document-tool 变异补充：摘要截断、权限判断、数量上限与错误码筛选。
 * 规则见 src/domains/document/document-tool.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { DOCUMENT_ELEMENT_CHANGES_MAX, DOCUMENT_SUGGEST_MAX } = await import('../../../src/protocol/index.ts')
const { DocumentError, EMPTY_DOCUMENTS, handleDocumentTool, anchorFromRange } = await import('../../../src/domains/document/index.ts')
const { EMPTY_PROJECTION } = await import('../../../src/domains/plan/index.ts')
const { feature, task } = await import('../../fixtures/plan-builders.mjs')

const AT = '2026-12-05T06:00:00.000Z'

const ANCHOR = anchorFromRange('原文', 0, 2, 1)

const CALLER = { role: 'topic', sessionId: 'S1', delegationDepth: 0, topicId: 'topic-a' }

function document(overrides = {}) {
  return {
    documentId: 'W1',
    planId: 'P1',
    taskId: 'T1',
    title: '方案',
    path: 'docs/w1.md',
    kind: 'markdown',
    text: '# 方案\n',
    revision: 1,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  }
}

function draft(index = 0) {
  return {
    anchor: ANCHOR,
    replacement: `改${index}`,
    rationale: '更准确',
    threadId: null,
  }
}

function deps(overrides                            = {})                   {
  return {
    commands: {
      propose: async () => ({ suggestionId: 'SU1' }),
      reply: async () => ({ commentId: 'C1' }),
      proposeElements: async () => ({ suggestionId: 'SE1' }),
    },
    documents: async () => ({ ...EMPTY_DOCUMENTS, items: new Map([['W1', document()]]) }),
    plans: async () => ({
      ...EMPTY_PROJECTION,
      tasks: new Map([['T1', task('T1', 'F1')]]),
      features: new Map([['F1', feature('F1', { topicId: 'topic-a' })]]),
    }),
    ...overrides,
  }
}

const SUGGEST                       = { action: 'suggest', documentId: 'W1', suggestions: [draft()] }

test('cowork_document：摘要超过 600 字符时截到 599 字加省略号', async () => {
  const result = await handleDocumentTool(CALLER, {
    action: 'suggest',
    documentId: 'x'.repeat(700),
    suggestions: [draft()],
  }, deps({ documents: async () => EMPTY_DOCUMENTS }))
  assert.equal(result.summary.length, 600)
  assert.equal(result.summary.endsWith('…'), true)
})

test('cowork_document：摘要正好 600 字符时原样保留', async () => {
  const prefix = '工作项不存在：'
  const summary = prefix + 'x'.repeat(600 - prefix.length)
  const result = await handleDocumentTool(CALLER, {
    action: 'suggest',
    documentId: 'x'.repeat(600 - prefix.length),
    suggestions: [draft()],
  }, deps({ documents: async () => EMPTY_DOCUMENTS }))
  assert.equal(result.summary, summary)
})

test('cowork_document：截断时保留前 599 个字符', async () => {
  const result = await handleDocumentTool(CALLER, {
    action: 'suggest',
    documentId: 'y'.repeat(700),
    suggestions: [draft()],
  }, deps({ documents: async () => EMPTY_DOCUMENTS }))
  assert.equal(result.summary, `工作项不存在：${'y'.repeat(700)}`.slice(0, 599) + '…')
})

test('cowork_document：任务不在投影里时按无权限处理，不崩', async () => {
  const result = await handleDocumentTool(CALLER, SUGGEST, deps({
    documents: async () => ({ ...EMPTY_DOCUMENTS, items: new Map([['W1', document()]]) }),
    plans: async () => EMPTY_PROJECTION,
  }))
  assert.deepEqual(result, {
    ok: false,
    results: [{ index: 0, id: null, error: 'not_permitted' }],
    summary: '无权修改工作项 W1',
  })
})

test('cowork_document：建议正好 DOCUMENT_SUGGEST_MAX 条时照收', async () => {
  const suggestions = Array.from({ length: DOCUMENT_SUGGEST_MAX }, (_, index) => draft(index))
  const result = await handleDocumentTool(CALLER, { action: 'suggest', documentId: 'W1', suggestions }, deps())
  assert.equal(result.ok, true)
  assert.equal(result.results.length, DOCUMENT_SUGGEST_MAX)
})

test('cowork_document：元素修改正好 DOCUMENT_ELEMENT_CHANGES_MAX 处时照收', async () => {
  const result = await handleDocumentTool(CALLER, {
    action: 'suggest_elements',
    documentId: 'W1',
    changes: Array.from({ length: DOCUMENT_ELEMENT_CHANGES_MAX }, () => ({})        ),
    rationale: '批量',
    threadId: null,
  }, deps())
  assert.equal(result.ok, true)
  assert.equal(result.summary, `已提交按元素建议（${DOCUMENT_ELEMENT_CHANGES_MAX} 处修改），等用户在画布上处理。`)
})

for (const action of ['suggest', 'reply', 'suggest_elements']        ) {
  test(`cowork_document：${action} 遇到不在工具错误码里的 DocumentError 时原样抛出`, async () => {
    const failing = deps({
      documents: async () => ({
        ...EMPTY_DOCUMENTS,
        items: new Map([['W1', document()]]),
        threads: new Map([['H1', {
          threadId: 'H1', documentId: 'W1', anchor: ANCHOR, element: null,
          anchorStatus: 'exact', comments: [], resolved: false, askedAt: null, askedSessionId: null, createdAt: AT,
        }]]),
      }),
      commands: {
        propose: async () => {
          throw new DocumentError('unknown_suggestion')
        },
        reply: async () => {
          throw new DocumentError('unknown_suggestion')
        },
        proposeElements: async () => {
          throw new DocumentError('unknown_suggestion')
        },
      },
    })
    const params                       = action === 'suggest'
      ? { action, documentId: 'W1', suggestions: [draft()] }
      : action === 'reply'
        ? { action, threadId: 'H1', body: '回复' }
        : { action, documentId: 'W1', changes: [{}         ], rationale: '改', threadId: null }
    await assert.rejects(handleDocumentTool(CALLER, params, failing), (error        ) =>
      error instanceof DocumentError && error.code === 'unknown_suggestion')
  })
}
