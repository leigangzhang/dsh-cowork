/**
 * Pure document list model: stage parity with the domain rule, summaries,
 * relative time, filters, counts, subtitles and the studio-entry projection.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const {
  KIND_BADGE,
  STAGE_FILTERS,
  STAGE_GROUPS,
  attentionCount,
  countStages,
  documentIdsFromStudio,
  documentStage,
  documentSubtitle,
  filterByTitle,
  relativeTime,
  summarizeDocuments,
} = await import('../../../src/client/document/document-model.ts')

const ISO = '2026-12-15T00:00:00.000Z'

function thread(overrides = {}) {
  const { comments = [{ commentId: 'c1', author: 'topic', body: 'hi', createdAt: ISO }], ...rest } = overrides
  return {
    threadId: 'th1',
    documentId: 'd1',
    anchor: null,
    element: null,
    anchorStatus: 'exact',
    resolved: false,
    askedAt: null,
    askedSessionId: null,
    createdAt: ISO,
    ...rest,
    comments,
  }
}

function suggestion(overrides = {}) {
  return {
    suggestionId: 's1',
    documentId: 'd1',
    threadId: null,
    anchor: { quote: 'x', prefix: '', suffix: '', startLine: 1, endLine: 1, revision: 1 },
    replacement: 'y',
    author: 'topic',
    rationale: '',
    status: 'open',
    createdAt: ISO,
    resolvedAt: null,
    ...overrides,
  }
}

function elementSuggestion(overrides = {}) {
  return {
    suggestionId: 'es1',
    documentId: 'd1',
    threadId: null,
    changes: [],
    author: 'topic',
    rationale: '',
    status: 'open',
    createdAt: ISO,
    resolvedAt: null,
    ...overrides,
  }
}

function view(overrides = {}) {
  const base = {
    item: {
      documentId: 'd1',
      planId: null,
      taskId: null,
      title: '文档标题',
      path: 'docs/a.md',
      kind: 'markdown',
      text: '正文',
      revision: 1,
      createdAt: ISO,
      updatedAt: ISO,
    },
    threads: [],
    suggestions: [],
    elementSuggestions: [],
    confirmedRevision: null,
  }
  const { item, ...rest } = overrides
  return { ...base, ...rest, item: { ...base.item, ...(item ?? {}) } }
}

function task(overrides = {}) {
  return {
    taskId: 't1',
    title: '任务标题',
    status: 'active',
    planId: 'p1',
    ...overrides,
  }
}

test('kind badges match the lab labels', () => {
  assert.deepEqual(KIND_BADGE, { markdown: 'MD', diagram: '图', canvas: '画' })
})

test('documentStage follows the domain order and rules', () => {
  assert.equal(documentStage(view({ confirmedRevision: 1 }), 'active'), 'done')
  assert.equal(documentStage(view({ confirmedRevision: 1, suggestions: [suggestion()] }), null), 'done')
  assert.equal(documentStage(view(), 'cancelled'), 'done')
  assert.equal(documentStage(view(), 'cancelled'), 'done')

  assert.equal(documentStage(view({ suggestions: [suggestion()] }), 'active'), 'confirm')
  assert.equal(documentStage(view({ suggestions: [suggestion({ status: 'accepted' })] }), 'active'), 'active')
  assert.equal(documentStage(view({ elementSuggestions: [elementSuggestion()] }), 'active'), 'confirm')
  assert.equal(documentStage(view({ elementSuggestions: [elementSuggestion({ status: 'stale' })] }), 'active'), 'active')

  for (const author of ['topic', 'master']) {
    assert.equal(documentStage(view({ threads: [thread({ comments: [{ commentId: 'c1', author, body: '', createdAt: ISO }] })] }), 'active'), 'feedback')
  }
  assert.equal(documentStage(view({ threads: [thread({ comments: [{ commentId: 'c1', author: 'user', body: 'x', createdAt: ISO }] })] }), 'active'), 'active')
  assert.equal(documentStage(view({ threads: [thread({ comments: [] })] }), 'active'), 'active')
  assert.equal(documentStage(view({ threads: [thread({ resolved: true })] }), 'active'), 'active')

  // The domain rule also moves finished task statuses to confirm.
  for (const status of ['reported', 'in_review', 'merge_ready', 'done']) {
    assert.equal(documentStage(view(), status), 'confirm', status)
  }
  assert.equal(documentStage(view(), 'active'), 'active')
  assert.equal(documentStage(view(), null), 'active')
})

test('summarizeDocuments resolves the task and counts open threads', () => {
  const tasks = new Map([
    ['t1', task()],
    ['t2', task({ taskId: 't2', status: 'cancelled' })],
  ])
  const a = view({ item: { documentId: 'd1', taskId: 't1' }, threads: [thread(), thread({ threadId: 'th2', resolved: true })] })
  const b = view({ item: { documentId: 'd2', taskId: 'missing' } })
  const c = view({ item: { documentId: 'd3', taskId: null } })
  const summaries = summarizeDocuments([a, b, c], tasks)
  assert.equal(summaries.length, 3)
  assert.equal(summaries[0].task, tasks.get('t1'))
  assert.equal(summaries[0].stage, 'feedback')
  assert.equal(summaries[0].openThreads, 1)
  assert.equal(summaries[1].task, null)
  assert.equal(summaries[1].stage, 'active')
  assert.equal(summaries[2].task, null)
  assert.equal(summaries[2].stage, 'active')
  assert.equal(summarizeDocuments([], tasks).length, 0)
})

test('attentionCount counts confirm and feedback rows', () => {
  const summaries = summarizeDocuments(
    [
      view({ documentId: 'd1', suggestions: [suggestion()] }),
      view({ item: { documentId: 'd2' }, threads: [thread()] }),
      view({ item: { documentId: 'd3' } }),
      view({ item: { documentId: 'd4' }, confirmedRevision: 1 }),
    ],
    new Map(),
  )
  assert.equal(attentionCount(summaries), 2)
  assert.equal(attentionCount([]), 0)
})

test('relativeTime minutes, hours and days with a one-minute floor', () => {
  const now = '2026-12-15T12:00:00.000Z'
  assert.equal(relativeTime('2026-12-15T12:00:30.000Z', now), '1 分钟')
  assert.equal(relativeTime('2026-12-15T11:30:00.000Z', now), '30 分钟')
  assert.equal(relativeTime('2026-12-15T11:01:00.000Z', now), '59 分钟')
  assert.equal(relativeTime('2026-12-15T11:00:00.000Z', now), '1 小时')
  assert.equal(relativeTime('2026-12-14T13:00:00.000Z', now), '23 小时')
  assert.equal(relativeTime('2026-12-14T12:00:00.000Z', now), '1 天')
  assert.equal(relativeTime('2026-12-12T12:00:00.000Z', now), '3 天')
  assert.equal(relativeTime('2026-12-15T12:00:01.000Z', now), '1 分钟')
})

test('documentSubtitle joins task, id and open threads, or 手动打开', () => {
  const manual = { view: view(), stage: 'active', task: null, openThreads: 0 }
  assert.equal(documentSubtitle(manual), '手动打开')
  assert.equal(documentSubtitle({ ...manual, openThreads: 2 }), '手动打开 · 批注 2')
  const withTask = { ...manual, task: task(), openThreads: 0 }
  assert.equal(documentSubtitle(withTask), '任务标题 · t1')
  assert.equal(documentSubtitle({ ...withTask, openThreads: 1 }), '任务标题 · t1 · 批注 1')
})

test('filterByTitle trims and matches case-insensitively, empty query returns the input', () => {
  const entries = summarizeDocuments(
    [
      view({ item: { documentId: 'd1', title: 'Alpha Doc' } }),
      view({ item: { documentId: 'd2', title: 'beta' } }),
    ],
    new Map(),
  )
  assert.equal(filterByTitle(entries, '   '), entries)
  assert.equal(filterByTitle(entries, ''), entries)
  assert.deepEqual(filterByTitle(entries, ' ALPHA ').map((entry) => entry.view.item.documentId), ['d1'])
  assert.deepEqual(filterByTitle(entries, 'doc').map((entry) => entry.view.item.documentId), ['d1'])
  assert.deepEqual(filterByTitle(entries, 'zzz'), [])
})

test('countStages includes all and each stage present', () => {
  const entries = summarizeDocuments(
    [
      view({ item: { documentId: 'd1' }, suggestions: [suggestion()] }),
      view({ item: { documentId: 'd2' }, threads: [thread()] }),
      view({ item: { documentId: 'd3' } }),
      view({ item: { documentId: 'd4' }, confirmedRevision: 1 }),
    ],
    new Map(),
  )
  const counts = countStages(entries)
  assert.equal(counts.get('all'), 4)
  assert.equal(counts.get('confirm'), 1)
  assert.equal(counts.get('feedback'), 1)
  assert.equal(counts.get('active'), 1)
  assert.equal(counts.get('done'), 1)
  assert.equal(countStages([]).get('all'), 0)
})

test('stage filters expose all / confirm / feedback / active with the lab labels', () => {
  assert.deepEqual(STAGE_FILTERS.map((entry) => [entry.id, entry.label]), [
    ['all', '全部'],
    ['confirm', '待确认'],
    ['feedback', '需反馈'],
    ['active', '进行中'],
  ])
  assert.deepEqual(STAGE_GROUPS.map((entry) => entry.id), ['confirm', 'feedback', 'active'])
  assert.deepEqual(STAGE_FILTERS.slice(1), [...STAGE_GROUPS])
})

test('documentIdsFromStudio keeps document targets in order and drops repeats', () => {
  const entry = (target, entryId = 'e') => ({
    entryId,
    category: 'document',
    subtype: '文档',
    title: 't',
    subtitle: '',
    at: ISO,
    linked: true,
    target,
    sessionId: null,
    removable: false,
  })
  const ids = documentIdsFromStudio([
    entry({ kind: 'document', documentId: 'd1' }, 'e1'),
    entry({ kind: 'plan', planId: 'p1' }, 'e2'),
    entry({ kind: 'document', documentId: 'd2' }, 'e3'),
    entry({ kind: 'asset', assetId: 'a1' }, 'e4'),
    entry({ kind: 'document', documentId: 'd1' }, 'e5'),
    entry({ kind: 'inbox', itemId: 'i1' }, 'e6'),
  ])
  assert.deepEqual(ids, ['d1', 'd2'])
  assert.deepEqual(documentIdsFromStudio([]), [])
})
