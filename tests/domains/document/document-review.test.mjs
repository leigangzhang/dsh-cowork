/**
 * document 等价复核（T-0074）：documentView 批注排序里 anchor 为 null 的回退。
 * 规则见 src/domains/document/document.ts 文件头：批注按 anchor.startLine 升序，anchor 为 null 按 0。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { documentView } = await import('../../../src/domains/document/index.ts')

const EARLY = '2026-12-13T06:00:00.000Z'
const LATE = '2026-12-13T07:00:00.000Z'

function item() {
  return {
    documentId: 'W1',
    planId: 'P1',
    taskId: 'T1',
    title: '方案',
    path: 'docs/plan.md',
    kind: 'markdown',
    text: '# 方案\n苹果很好。\n',
    revision: 1,
    createdAt: EARLY,
    updatedAt: EARLY,
  }
}

function thread(threadId, startLine, createdAt) {
  return {
    threadId,
    documentId: 'W1',
    anchor: startLine === null
      ? null
      : { revision: 1, quote: '苹果', prefix: '', suffix: '', startLine, endLine: startLine },
    element: startLine === null ? { elementId: 'r1', label: '方块', revision: 1 } : null,
    anchorStatus: 'exact',
    comments: [{ commentId: `C-${threadId}`, author: 'user', body: '正文', createdAt }],
    resolved: false,
    askedAt: null,
    askedSessionId: null,
    createdAt,
  }
}

function projection(threads                            )                     {
  return {
    seq: 1,
    items: new Map([['W1', item()]]),
    threads: new Map(threads.map((entry) => [entry.threadId, entry])),
    suggestions: new Map(),
    elementSuggestions: new Map(),
    confirmations: new Map(),
  }
}

test('documentView：anchor 为 null 的批注按第 0 行排最前，不被 createdAt 抢到前面', () => {
  const view = documentView(projection([
    thread('T-null', null, LATE),
    thread('T-line5', 5, EARLY),
  ]), 'W1')
  assert.deepEqual(view?.threads.map((entry) => entry.threadId), ['T-null', 'T-line5'])
})
