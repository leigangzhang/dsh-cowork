/**
 * 文档查看器外壳纯逻辑：props 默认值、模式支持、视图标记、计数、面包屑、源码行与批注列开关。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const {
  DOCUMENT_MODES,
  confirmBlocked,
  crumbRest,
  documentDataMode,
  documentKindSupported,
  documentTabCounts,
  documentTabSettings,
  documentViewFlags,
  drawerShown,
  sourceLineText,
  sourceLines,
  threadCountLabel,
  threadsState,
} = await import('../../../src/client/document/document-tab-model.ts')

function thread(overrides = {}) {
  return { threadId: 'TH1', resolved: false, ...overrides }
}

function suggestion(overrides = {}) {
  return { suggestionId: 'SG1', status: 'open', threadId: 'TH1', ...overrides }
}

function view(overrides = {}) {
  return {
    item: { revision: 2, kind: 'markdown', title: '列表视图', path: 'docs/a.md' },
    threads: [],
    suggestions: [],
    elementSuggestions: [],
    confirmedRevision: null,
    ...overrides,
  }
}

test('DOCUMENT_MODES: 本阶段三态（阅读/编辑/源码）', () => {
  assert.deepEqual(DOCUMENT_MODES.map((entry) => entry.id), ['read', 'edit', 'source'])
  assert.deepEqual(DOCUMENT_MODES.map((entry) => entry.label), ['阅读', '编辑', '源码'])
})

test('documentTabSettings: 未给的 props 用默认值', () => {
  const settings = documentTabSettings({ view: view() })
  assert.equal(settings.actions, null)
  assert.equal(settings.task, null)
  assert.equal(settings.topicName, null)
  assert.equal(settings.topicActive, false)
  assert.equal(settings.topicTitle, null)
  assert.equal(settings.onBack, null)
  assert.equal(settings.utcOffsetMinutes, 0)
  assert.equal(settings.initialMode, 'read')
  assert.equal(settings.onOpenPath, undefined)
  assert.equal(settings.onReload, undefined)
})

test('documentTabSettings: 已给的 props 原样保留', () => {
  const actions = {}
  const task = { taskId: 'T4', title: '列表视图' }
  const onBack = () => {}
  const onOpenPath = () => {}
  const onReload = () => {}
  const settings = documentTabSettings({
    view: view(),
    actions,
    task,
    topicName: '主题',
    topicActive: true,
    topicTitle: '标题',
    onBack,
    utcOffsetMinutes: 480,
    initialMode: 'edit',
    onOpenPath,
    onReload,
  })
  assert.equal(settings.actions, actions)
  assert.equal(settings.task, task)
  assert.equal(settings.topicName, '主题')
  assert.equal(settings.topicActive, true)
  assert.equal(settings.topicTitle, '标题')
  assert.equal(settings.onBack, onBack)
  assert.equal(settings.utcOffsetMinutes, 480)
  assert.equal(settings.initialMode, 'edit')
  assert.equal(settings.onOpenPath, onOpenPath)
  assert.equal(settings.onReload, onReload)
})

test('文档种类：只有 markdown 支持三态；diagram / canvas 走占位', () => {
  assert.equal(documentKindSupported('markdown'), true)
  assert.equal(documentKindSupported('diagram'), false)
  assert.equal(documentKindSupported('canvas'), false)
})

test('documentDataMode: markdown 用当前模式，其余用种类名', () => {
  assert.equal(documentDataMode('markdown', 'source'), 'source')
  assert.equal(documentDataMode('diagram', 'read'), 'diagram')
  assert.equal(documentDataMode('canvas', 'edit'), 'canvas')
})

test('documentViewFlags: 阅读/源码/编辑宽窄与批注列', () => {
  assert.deepEqual(documentViewFlags('markdown', 'read', 0, 1080), { editDoc: false, drawerMode: false })
  assert.deepEqual(documentViewFlags('markdown', 'source', 0, 1080), { editDoc: false, drawerMode: true })
  assert.deepEqual(documentViewFlags('markdown', 'edit', 0, 1080), { editDoc: true, drawerMode: false })
  assert.deepEqual(documentViewFlags('markdown', 'edit', 500, 1080), { editDoc: true, drawerMode: true })
  assert.deepEqual(documentViewFlags('markdown', 'edit', 1080, 1080), { editDoc: true, drawerMode: false })
  assert.deepEqual(documentViewFlags('diagram', 'edit', 500, 1080), { editDoc: false, drawerMode: false })
  assert.deepEqual(documentViewFlags('canvas', 'source', 0, 1080), { editDoc: false, drawerMode: false })
})

test('threadsState: shown / hidden', () => {
  assert.equal(threadsState(true), 'shown')
  assert.equal(threadsState(false), 'hidden')
})

test('documentTabCounts: 待处理建议（含元素建议）、未解决批注、同批注下的建议与已确认', () => {
  const counts = documentTabCounts(view({
    threads: [thread(), thread({ threadId: 'TH2', resolved: true })],
    suggestions: [
      suggestion(),
      suggestion({ suggestionId: 'SG2', threadId: 'TH1' }),
      suggestion({ suggestionId: 'SG3', threadId: null }),
      suggestion({ suggestionId: 'SG4', status: 'accepted' }),
    ],
    elementSuggestions: [
      { suggestionId: 'ES1', status: 'open' },
      { suggestionId: 'ES2', status: 'rejected' },
    ],
    confirmedRevision: 2,
  }))
  assert.equal(counts.pendingSuggestions, 4)
  assert.equal(counts.openThreads, 1)
  assert.equal(counts.groupedSuggestions, 2)
  assert.equal(counts.confirmed, true)
})

test('documentTabCounts: 已确认版本不等于当前版本时为未确认', () => {
  const counts = documentTabCounts(view({ confirmedRevision: 1 }))
  assert.equal(counts.confirmed, false)
  assert.equal(documentTabCounts(view()).confirmed, false)
})

test('threadCountLabel: 同一批注多条建议才一起计数', () => {
  assert.equal(threadCountLabel({ openThreads: 1, groupedSuggestions: 1 }), '批注 1')
  assert.equal(threadCountLabel({ openThreads: 1, groupedSuggestions: 2 }), '批注 3')
  assert.equal(threadCountLabel({ openThreads: 0, groupedSuggestions: 0 }), '批注 0')
})

test('confirmBlocked: 没有命令、已确认或正在确认', () => {
  const counts = { confirmed: false }
  assert.equal(confirmBlocked(null, counts, false), true)
  assert.equal(confirmBlocked({}, { confirmed: true }, false), true)
  assert.equal(confirmBlocked({}, counts, true), true)
  assert.equal(confirmBlocked({}, counts, false), false)
})

test('crumbRest: 有任务显示标题与 taskId，手动打开单独文案', () => {
  assert.equal(crumbRest(null, '列表视图'), ' · 手动打开')
  assert.equal(crumbRest({ taskId: 'T4', title: '列表视图' }, '列表视图'), ' · 列表视图 T4')
})

test('sourceLines / sourceLineText: 去末尾换行、保留空行显示空格', () => {
  assert.deepEqual(sourceLines('a\nb\n'), ['a', 'b'])
  assert.deepEqual(sourceLines('a\n\n'), ['a', ''])
  assert.deepEqual(sourceLines(''), [''])
  assert.equal(sourceLineText(''), ' ')
  assert.equal(sourceLineText('a'), 'a')
})

test('drawerShown: 仅窄栏编辑或源码且抽屉展开时显示批注列', () => {
  assert.equal(drawerShown({ drawerMode: false }, true), false)
  assert.equal(drawerShown({ drawerMode: true }, false), false)
  assert.equal(drawerShown({ drawerMode: true }, true), true)
})
