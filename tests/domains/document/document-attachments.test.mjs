import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createDocumentCommands, projectDocuments, documentView, EMPTY_DOCUMENTS, DocumentError } = await import('../../../src/domains/document/index.ts')

const NOW = '2026-12-13T06:00:00.000Z'
const ITEM = {
  documentId: 'W1', planId: 'P1', taskId: 'T1', title: '方案', path: 'docs/plan.md',
  kind: 'markdown', text: '# 方案\n', revision: 1, createdAt: NOW, updatedAt: NOW,
}
const FILE = { name: 'a.png', mediaType: 'image/png', size: 10, url: 'data:image/png;base64,AA==' }
const ANCHOR = { revision: 1, quote: '方案', prefix: '# ', suffix: '\n', startLine: 1, endLine: 1, start: 2, end: 4 }

async function setup() {
  const ports = createMemoryPorts(NOW)
  await ports.events.append([{ at: NOW, projectId: 'proj', type: 'document.created', actor: 'topic', payload: { item: ITEM } }])
  const commands = createDocumentCommands({
    projectId: 'proj', ports,
    newThreadId: () => 'TH', newCommentId: () => 'C', newSuggestionId: () => 'S',
    resolveSession: async () => null,
  })
  const comments = async () =>
    documentView(projectDocuments(EMPTY_DOCUMENTS, await ports.events.read()), 'W1')?.threads[0]?.comments ?? []
  return { commands, comments }
}

test('批注附件：有附件时正文可以为空，attachmentId 按评论编号', async () => {
  const { commands, comments } = await setup()
  await commands.addAnnotation({ documentId: 'W1', anchor: ANCHOR, body: ' ', author: 'user', attachments: [FILE] })
  await commands.reply({ threadId: 'TH', body: '见图', author: 'user' })
  const list = await comments()
  assert.equal(list[0]?.body, '')
  assert.deepEqual(list[0]?.attachments, [{ ...FILE, attachmentId: 'C-1' }])
  assert.equal(list[1]?.attachments, undefined)
})

test('批注附件：协议相对地址 //host 不算站内路径（L5 F4）', async () => {
  const { commands } = await setup()
  await assert.rejects(
    () => commands.addAnnotation({
      documentId: 'W1', anchor: ANCHOR, body: 'x', author: 'user',
      attachments: [{ ...FILE, url: '//host/asset.png' }],
    }),
    (error) => error instanceof DocumentError && error.code === 'bad_attachment',
  )
  await commands.addAnnotation({
    documentId: 'W1', anchor: ANCHOR, body: 'x', author: 'user',
    attachments: [{ ...FILE, url: '/site/asset.png' }],
  })
})

test('批注附件：超个数、超大小、地址不接受都拒绝', async () => {
  const { commands } = await setup()
  for (const attachments of [
    Array.from({ length: 7 }, () => FILE),
    [{ ...FILE, size: 3 * 1024 * 1024 }],
    [{ ...FILE, url: 'javascript:alert(1)' }],
    [{ ...FILE, url: '//host/asset.png' }],
    [{ ...FILE, name: ' ' }],
  ]) {
    await assert.rejects(
      () => commands.addAnnotation({ documentId: 'W1', anchor: ANCHOR, body: 'x', author: 'user', attachments }),
      (error) => error instanceof DocumentError && error.code === 'bad_attachment',
   )
  }
})
