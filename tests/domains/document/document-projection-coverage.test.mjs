/** 工作项投影覆盖补齐（T-0068）：重复的批注/建议、未知建议、已处理的元素建议。 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { EMPTY_DOCUMENTS, projectDocuments } = await import('../../../src/domains/document/index.ts')
const { ProjectionError } = await import('../../../src/domains/plan/index.ts')

const AT = '2026-12-05T06:00:00.000Z'

const document = {
  documentId: 'D1',
  planId: null,
  taskId: null,
  title: '方案',
  path: 'docs/plan.md',
  kind: 'markdown',
  text: 'hello',
  revision: 1,
  createdAt: AT,
  updatedAt: AT,
}

const anchor = {
  quote: 'he',
  prefix: '',
  suffix: 'llo',
  startLine: 1,
  endLine: 1,
  revision: 1,
}

const thread = {
  threadId: 'TH1',
  documentId: 'D1',
  anchor,
  element: null,
  anchorStatus: 'exact',
  comments: [{ commentId: 'C1', author: 'user', body: '改一下', createdAt: AT }],
  resolved: false,
  askedAt: null,
  askedSessionId: null,
  createdAt: AT,
}

const suggestion = {
  suggestionId: 'SG1',
  documentId: 'D1',
  threadId: null,
  anchor,
  replacement: 'Hello',
  author: 'topic',
  rationale: '',
  status: 'open',
  createdAt: AT,
  resolvedAt: null,
}

const elementSuggestion = {
  suggestionId: 'SG2',
  documentId: 'D1',
  threadId: null,
  changes: [{ elementId: 'e1', baseVersion: null, element: { id: 'e1', version: 1 } }],
  author: 'topic',
  rationale: '',
  status: 'open',
  createdAt: AT,
  resolvedAt: null,
}

let seq = 0
const ev = (type, payload) =>
  ({ seq: ++seq, at: AT, projectId: 'proj', type, actor: 'user', payload })
const created = () => ev('document.created', { item: document })
const project = (events) => projectDocuments(EMPTY_DOCUMENTS, events)

function rejectsProjection(events, seqAtFailure, message) {
  assert.throws(() => project(events), (error) => {
    assert.ok(error instanceof ProjectionError)
    assert.equal(error.seq, seqAtFailure)
    assert.match(error.message, message)
    return true
  })
}

test('projectDocuments：同一个 threadId 重复插入 → ProjectionError', () => {
  seq = 0
  rejectsProjection([created(), ev('annotation.added', { thread }), ev('annotation.added', { thread })], 3, /批注已存在：TH1/)
})

test('projectDocuments：文字建议 id 与已有建议重复 → ProjectionError', () => {
  seq = 0
  rejectsProjection(
    [
      created(),
      ev('suggestion.proposed', { suggestion }),
      ev('suggestion.proposed', { suggestion: { ...suggestion, replacement: '别的' } }),
    ],
    3,
    /建议已存在：SG1/,
 )
})

test('projectDocuments：按元素建议 id 与文字建议重复 → ProjectionError', () => {
  seq = 0
  rejectsProjection(
    [created(), ev('suggestion.proposed', { suggestion }), ev('suggestion.elements_proposed', { suggestion: { ...elementSuggestion, suggestionId: 'SG1' } })],
    3,
    /建议已存在：SG1/,
 )
})

test('projectDocuments：按元素建议 id 与已有元素建议重复 → ProjectionError', () => {
  seq = 0
  rejectsProjection(
    [created(), ev('suggestion.elements_proposed', { suggestion: elementSuggestion }), ev('suggestion.elements_proposed', { suggestion: elementSuggestion })],
    3,
    /建议已存在：SG2/,
 )
})

test('projectDocuments：处理不存在的建议 → ProjectionError', () => {
  seq = 0
  rejectsProjection([created(), ev('suggestion.resolved', { suggestionId: 'nope', status: 'accepted' })], 2, /建议不存在：nope/)
})

test('projectDocuments：按元素建议已处理过再处理 → ProjectionError 带当前状态', () => {
  seq = 0
  rejectsProjection(
    [
      created(),
      ev('suggestion.elements_proposed', { suggestion: elementSuggestion }),
      ev('suggestion.resolved', { suggestionId: 'SG2', status: 'accepted' }),
      ev('suggestion.resolved', { suggestionId: 'SG2', status: 'rejected' }),
    ],
    4,
    /建议状态是 accepted，不是 open/,
 )
})
