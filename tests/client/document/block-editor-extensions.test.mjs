/**
 * 块内编辑器扩展：用假 vendor 验证两种主题、快捷键绑定与内容属性；
 * 运行时代码不静态导入 CodeMirror。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const { buildEditorExtensions } = await import('../../../src/client/document/block-editor-extensions.ts')

function fakeVendor() {
  const themes = []
  const keymaps = []
  const attrs = []
  const listeners = []
  const vendor = {
    markdown: () => ({ kind: 'markdown' }),
    history: () => ({ kind: 'history' }),
    bracketMatching: () => ({ kind: 'bracket' }),
    defaultKeymap: [{ key: 'Default' }],
    historyKeymap: [{ key: 'History' }],
    keymap: { of: (bindings) => { keymaps.push(bindings); return { kind: 'keymap', bindings } } },
    EditorView: {
      theme: (spec) => { themes.push(spec); return { kind: 'theme', spec } },
      lineWrapping: { kind: 'lineWrapping' },
      contentAttributes: { of: (value) => { attrs.push(value); return { kind: 'contentAttributes', value } } },
      updateListener: { of: (fn) => { listeners.push(fn); return { kind: 'updateListener', fn } } },
    },
  }
  return { vendor, themes, keymaps, attrs, listeners }
}

function options(variant) {
  const calls = { save: 0, cancel: 0, formats: [], updates: [] }
  return {
    calls,
    options: {
      variant,
      onSave: () => { calls.save += 1 },
      onCancel: () => { calls.cancel += 1 },
      onFormat: (format) => calls.formats.push(format),
      onUpdate: (update) => calls.updates.push(update),
    },
  }
}

test('card 与 inline 两种变体：主题、内容属性与更新监听都已挂上', () => {
  for (const variant of ['card', 'inline']) {
    const { vendor, themes, attrs, listeners } = fakeVendor()
    const { options: opts } = options(variant)
    const extensions = buildEditorExtensions(vendor, opts)
    assert.equal(extensions.length, 8)
    assert.deepEqual(extensions.map((ext) => ext.kind), [
      'markdown', 'history', 'bracket', 'keymap', 'lineWrapping', 'theme', 'contentAttributes', 'updateListener',
    ])
    assert.equal(themes.length, 1)
    assert.equal(themes[0]['&'].fontSize, variant === 'inline' ? '14px' : '13px')
    assert.equal(attrs[0]['data-testid'], 'block-editor-input')
    assert.equal(attrs[0]['aria-label'], '块内 Markdown 编辑')
    assert.equal(listeners[0], opts.onUpdate)
  }
})

test('快捷键：Mod-Enter 保存、Escape 取消、Mod-b 加粗、Mod-i 斜体', () => {
  const { vendor, keymaps } = fakeVendor()
  const { calls, options: opts } = options('card')
  buildEditorExtensions(vendor, opts)
  const bindings = keymaps[0]
  assert.deepEqual(
    bindings.map((binding) => binding.key),
    ['Mod-Enter', 'Escape', 'Mod-b', 'Mod-i', 'Default', 'History'],
  )
  for (const binding of bindings.slice(0, 4)) {
    assert.equal(binding.run(), true)
  }
  assert.equal(calls.save, 1)
  assert.equal(calls.cancel, 1)
  assert.deepEqual(calls.formats, ['bold', 'italic'])
})
