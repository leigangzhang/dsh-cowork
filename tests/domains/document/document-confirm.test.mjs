/**
 * 工作项确认（P6 补充，模块 document-confirm）。规则正文见 src/domains/document/document.ts 文件头第五条。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createDocumentCommands, EMPTY_DOCUMENTS, projectDocuments, DocumentError, documentView } = await import('../../../src/domains/document/index.ts')
const { ProjectionError } = await import('../../../src/domains/plan/index.ts')

const { ruleOptions } = await import('../plan/pending.mjs')

const opts = ruleOptions('document-confirm')
const T0 = Date.parse('2026-12-05T06:00:00.000Z')
const at = (min) => new Date(T0 + min * 60_000).toISOString()

const ITEM = {
  documentId: 'W1',
  planId: 'P1',
  taskId: 'T1',
  title: '方案',
  path: 'docs/plan.md',
  kind: 'markdown',
  text: '# 方案\n',
  revision: 1,
  createdAt: at(0),
  updatedAt: at(0),
}

const ev = (seq, type, payload) =>
  ({ seq, at: at(seq), projectId: 'proj', type, actor: 'user', payload })

test('投影：确认记下版本；改版后 confirmedRevision 留在旧版本', opts, () => {
  const p = projectDocuments(EMPTY_DOCUMENTS, [
    ev(1, 'document.created', { item: ITEM }),
    ev(2, 'document.confirmed', { documentId: 'W1', revision: 1 }),
  ])
  assert.equal(documentView(p, 'W1')?.confirmedRevision, 1)
  const revised = projectDocuments(p, [ev(3, 'document.revised', { documentId: 'W1', revision: 2, text: '# 新\n', source: 'user' })])
  assert.equal(documentView(revised, 'W1')?.confirmedRevision, 1)
  assert.equal(documentView(revised, 'W1')?.item.revision, 2)
})

test('投影：确认不存在的工作项、或版本不是当前，抛 ProjectionError', opts, () => {
  const base = projectDocuments(EMPTY_DOCUMENTS, [ev(1, 'document.created', { item: ITEM })])
  assert.throws(() => projectDocuments(base, [ev(2, 'document.confirmed', { documentId: 'nope', revision: 1 })]), ProjectionError)
  assert.throws(() => projectDocuments(base, [ev(2, 'document.confirmed', { documentId: 'W1', revision: 2 })]), ProjectionError)
})

async function rejects(run, code) {
  await assert.rejects(run, (e) => e instanceof DocumentError && e.code === code, code)
}

test('命令：确认当前版本写事件；拒绝条件按顺序', opts, async () => {
  const ports = createMemoryPorts(at(10))
  await ports.events.append([{ at: at(0), projectId: 'proj', type: 'document.created', actor: 'topic', payload: { item: ITEM } }])
  const cmd = createDocumentCommands({
    projectId: 'proj',
    ports,
    newThreadId: () => 'TH',
    newCommentId: () => 'C',
    newSuggestionId: () => 'S',
    resolveSession: async () => null,
  })
  await rejects(() => cmd.confirm({ documentId: 'nope', revision: 1 }), 'unknown_item')
  await rejects(() => cmd.confirm({ documentId: 'W1', revision: 2 }), 'stale_revision')
  const head = await ports.events.head()
  await cmd.confirm({ documentId: 'W1', revision: 1 })
  const written = await ports.events.read(head)
  assert.deepEqual(written.map((e) => [e.type, e.actor, e.at, e.payload]), [['document.confirmed', 'user', at(10), { documentId: 'W1', revision: 1 }]])
  assert.equal(ports.publisher.published.length, 1)
  await rejects(() => cmd.confirm({ documentId: 'W1', revision: 1 }), 'no_change')

  await cmd.revise({ documentId: 'W1', baseRevision: 1, text: '# 改\n', source: 'user' })
  await cmd.confirm({ documentId: 'W1', revision: 2 })
  const v = documentView(projectDocuments(EMPTY_DOCUMENTS, await ports.events.read()), 'W1')
  assert.equal(v?.confirmedRevision, 2)
})
