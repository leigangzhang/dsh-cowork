/**
 * 右侧批注列纯逻辑：未解决批注、待处理建议数、作者标签、动作禁用与回复/解决回调。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const {
  authorLabel,
  drawerDisabled,
  drawerReplyCall,
  drawerResolveCall,
  drawerSuggestionCount,
  drawerThreads,
  drawerUpload,
} = await import('../../../src/client/document/thread-drawer-model.ts')

test('authorLabel: 三种作者的界面文案', () => {
  assert.equal(authorLabel('user'), '你')
  assert.equal(authorLabel('topic'), '主题')
  assert.equal(authorLabel('master'), '主会话')
})

test('drawerThreads: 只留未解决的批注', () => {
  const open = { threadId: 'TH1', resolved: false }
  const resolved = { threadId: 'TH2', resolved: true }
  assert.deepEqual(drawerThreads({ threads: [open, resolved] }), [open])
  assert.deepEqual(drawerThreads({ threads: [] }), [])
})

test('drawerSuggestionCount: 只数待处理（open）建议', () => {
  const view = {
    suggestions: [
      { suggestionId: 'SG1', status: 'open' },
      { suggestionId: 'SG2', status: 'accepted' },
      { suggestionId: 'SG3', status: 'open' },
    ],
  }
  assert.equal(drawerSuggestionCount(view), 2)
  assert.equal(drawerSuggestionCount({ suggestions: [] }), 0)
})

test('drawerDisabled: 没有动作或正在提交时禁用', () => {
  assert.equal(drawerDisabled(null, false), true)
  assert.equal(drawerDisabled({}, true), true)
  assert.equal(drawerDisabled({}, false), false)
})

test('drawerUpload: 没有动作时为 null，否则给出上传入口', () => {
  assert.equal(drawerUpload(null), null)
  const upload = () => Promise.resolve()
  assert.equal(drawerUpload({ uploadAttachment: upload }), upload)
})

test('drawerReplyCall: 没有动作返回 null；否则回复后调用 done', async () => {
  assert.equal(drawerReplyCall(null, 'TH1', '正文', [], () => {}), null)

  const calls = []
  const done = []
  const actions = {
    reply: (threadId, body, attachments) => {
      calls.push([threadId, body, attachments])
      return Promise.resolve()
    },
  }
  const attachments = [{ name: 'a.txt', mediaType: 'text/plain', size: 1, url: 'data:text/plain,a' }]
  const call = drawerReplyCall(actions, 'TH1', '回复', attachments, () => done.push(1))
  assert.equal(typeof call, 'function')
  await call()
  assert.deepEqual(calls, [['TH1', '回复', attachments]])
  assert.deepEqual(done, [1])
})

test('drawerResolveCall: 没有动作返回 null；否则把批注解决', async () => {
  assert.equal(drawerResolveCall(null, 'TH1'), null)

  const calls = []
  const actions = {
    resolveThread: (threadId, resolved) => {
      calls.push([threadId, resolved])
      return Promise.resolve()
    },
  }
  const call = drawerResolveCall(actions, 'TH1')
  await call()
  assert.deepEqual(calls, [['TH1', true]])
})
