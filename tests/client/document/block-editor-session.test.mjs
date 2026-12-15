/**
 * 块内编辑器会话纯逻辑：保存结果、格式/脏标记快照、整篇替换与挂载。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const {
  applyFormatToView,
  applyHeadingToView,
  formatSnapshot,
  initialFormatState,
  mountBlockEditor,
  saveOutcome,
} = await import('../../../src/client/document/block-editor-session.ts')

const DOC = 'alpha\nbeta\ngamma\n'

test('保存结果：草稿没变等同取消，变了返回整篇新文本与基础版本', () => {
  assert.deepEqual(saveOutcome(DOC, 3, 2, 2, 'beta', 'beta'), { kind: 'cancel' })
  assert.deepEqual(saveOutcome(DOC, 3, 2, 2, 'beta', 'BETA'), {
    kind: 'save',
    text: 'alpha\nBETA\ngamma\n',
    baseRevision: 3,
  })
})

test('格式快照：不需要挂载编辑器也能算出工具条状态与脏标记', () => {
  const source = '**bold**'
  const initial = initialFormatState('### title')
  assert.equal(initial.heading, 3)
  const same = formatSnapshot(source, source, 2, 4)
  assert.equal(same.dirty, false)
  assert.ok(same.formatState.active.has('bold'))
  const edited = formatSnapshot(source, '### title', 0, 0)
  assert.equal(edited.dirty, true)
  assert.equal(edited.formatState.heading, 3)
})

test('工具条格式与标题切换：无视图时不动，有视图时整篇替换并聚焦', () => {
  applyFormatToView(null, 'bold')
  applyHeadingToView(null, 2)

  const dispatches = []
  let focused = 0
  const view = {
    state: {
      doc: { toString: () => 'hello', length: 5 },
      selection: { main: { from: 0, to: 5 } },
    },
    dispatch: (tr) => dispatches.push(tr),
    focus: () => { focused += 1 },
  }
  applyFormatToView(view, 'bold')
  applyHeadingToView(view, 2)
  assert.equal(dispatches.length, 2)
  assert.deepEqual(dispatches[0], {
    changes: { from: 0, to: 5, insert: '**hello**' },
    selection: { anchor: 2, head: 7 },
  })
  assert.deepEqual(dispatches[1], {
    changes: { from: 0, to: 5, insert: '## hello' },
    selection: { anchor: 3, head: 8 },
  })
  assert.equal(focused, 2)
})

test('挂载：创建状态与视图，focus 一次，销毁视图', () => {
  const created = []
  const destroyed = []
  class FakeView {
    constructor(options) {
      this.options = options
      this.focusCalls = 0
    }
    focus() { this.focusCalls += 1 }
    destroy() { destroyed.push(this) }
  }
  FakeView.theme = (spec) => ({ spec })
  FakeView.lineWrapping = {}
  FakeView.contentAttributes = { of: (value) => ({ value }) }
  FakeView.updateListener = { of: (fn) => ({ fn }) }
  const vendor = {
    markdown: () => ({}),
    history: () => ({}),
    bracketMatching: () => ({}),
    defaultKeymap: [],
    historyKeymap: [],
    keymap: { of: (bindings) => ({ bindings }) },
    EditorState: { create: (options) => { created.push(options); return { options } } },
    EditorView: FakeView,
  }
  const mounted = mountBlockEditor(vendor, {}, {
    initialSource: 'beta',
    variant: 'inline',
    onSave: () => {},
    onCancel: () => {},
    onFormat: () => {},
    onUpdate: () => {},
  })
  assert.equal(created.length, 1)
  assert.equal(created[0].doc, 'beta')
  assert.equal(created[0].extensions.length, 8)
  assert.equal(mounted.view.focusCalls, 1)
  mounted.destroy()
  assert.equal(destroyed.length, 1)
  assert.equal(destroyed[0], mounted.view)
})
