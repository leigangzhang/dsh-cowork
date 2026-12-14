/**
 * Activity stream view models: category filter, day grouping, recent window and
 * row flags.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const {
  ACTIVITY_RECENT,
  CATEGORY_FILTERS,
  activityClock,
  activityGroups,
  activityRowModel,
  activityTargetRequest,
  dayLabel,
  documentTargetTitle,
  filterActivity,
  revokeErrorText,
  sliceActivity,
  targetLabel,
} = await import('../../../src/client/plan/activity-model.ts')
const { PanelApiError } = await import('../../../src/client/api.ts')

const NOW = '2026-12-05T09:16:00.000Z'

function entry(seq, overrides = {}) {
  return {
    seq,
    at: NOW,
    category: 'plan',
    label: '计划',
    text: `条目 ${seq}`,
    detail: '',
    planId: null,
    taskId: null,
    target: null,
    ...overrides,
  }
}

test('category chips and target labels', () => {
  assert.equal(ACTIVITY_RECENT, 7)
  assert.deepEqual(CATEGORY_FILTERS.map((item) => item.id), ['all', 'plan', 'topic', 'merge', 'asset', 'rule'])
  assert.equal(targetLabel(null), null)
  assert.equal(targetLabel({ kind: 'asset', assetId: 'a' }), null)
  assert.equal(targetLabel({ kind: 'inbox', itemId: 'i' }), '收件箱')
  assert.equal(targetLabel({ kind: 'plan', planId: 'p' }), '计划')
  assert.equal(targetLabel({ kind: 'document', documentId: 'd' }), '查看')
})

test('day labels use the configured offset for today, yesterday and older dates', () => {
  assert.equal(dayLabel(NOW, NOW, 480), '今天')
  assert.equal(dayLabel('2026-12-04T09:00:00.000Z', NOW, 480), '昨天')
  assert.equal(dayLabel('2026-12-01T09:00:00.000Z', NOW, 480), '12 月 1 日')
})

test('filtering and slicing keep the recent window', () => {
  const entries = [
    entry(1, { category: 'plan' }),
    entry(2, { category: 'rule' }),
    entry(3, { category: 'plan' }),
  ]
  assert.equal(filterActivity(entries, 'all').length, 3)
  assert.deepEqual(filterActivity(entries, 'plan').map((row) => row.seq), [1, 3])
  assert.deepEqual(sliceActivity(entries, true), { shown: entries, hiddenCount: 0 })
  assert.deepEqual(sliceActivity(entries, false), { shown: entries, hiddenCount: 0 })
  const many = Array.from({ length: 9 }, (_, index) => entry(index + 1))
  const collapsed = sliceActivity(many, false)
  assert.equal(collapsed.shown.length, 7)
  assert.equal(collapsed.hiddenCount, 2)
})

test('groups keep adjacent days together and count the whole filtered set', () => {
  const filtered = [
    entry(1, { at: '2026-12-05T09:00:00.000Z' }),
    entry(2, { at: '2026-12-05T08:00:00.000Z' }),
    entry(3, { at: '2026-12-04T09:00:00.000Z' }),
    entry(4, { at: '2026-12-01T09:00:00.000Z' }),
  ]
  const shown = filtered.slice(0, 3)
  const groups = activityGroups(filtered, shown, NOW, 480)
  assert.deepEqual(groups.map((group) => group.label), ['今天', '昨天'])
  assert.deepEqual(groups.map((group) => group.count), [2, 1, 1].slice(0, 2))
  assert.equal(groups[0].rows.length, 2)
  assert.equal(groups[1].rows.length, 1)
  const empty = activityGroups([], [], NOW, 480)
  assert.deepEqual(empty, [])
  const single = activityGroups([entry(5, { at: '2026-12-01T09:00:00.000Z' })], [entry(5, { at: '2026-12-01T09:00:00.000Z' })], NOW, 480)
  assert.equal(single[0].label, '12 月 1 日')
  assert.equal(single[0].count, 1)
})

test('row flags expose target, revoke and matching revoke errors', () => {
  const withTarget = entry(1, { target: { kind: 'plan', planId: 'p' }, revoke: { interjectionId: 'ij-1' } })
  assert.deepEqual(activityRowModel(withTarget, null), { targetText: '计划', showRevoke: true, errorText: null })
  assert.deepEqual(activityRowModel(entry(2), { seq: 2, text: '撤回失败' }), { targetText: null, showRevoke: false, errorText: '撤回失败' })
  assert.equal(activityRowModel(entry(3), { seq: 2, text: '撤回失败' }).errorText, null)
  assert.equal(revokeErrorText(new PanelApiError('already_revoked', 'x')), '这条插话已撤回')
  assert.equal(revokeErrorText(new Error('boom')), 'boom')
  assert.equal(activityClock('2026-12-05T09:16:00.000Z'), '2026-12-05T09:16:00.000Z')
})

test('target navigation requests map inbox and plan to tabs, document to the viewer seam', () => {
  assert.equal(activityTargetRequest(null), null)
  assert.equal(activityTargetRequest({ kind: 'asset', assetId: 'a' }), null)
  assert.deepEqual(activityTargetRequest({ kind: 'inbox', itemId: 'I1' }), { kind: 'tab', tab: 'topics', inboxId: 'I1' })
  assert.deepEqual(activityTargetRequest({ kind: 'plan', planId: 'P1' }), { kind: 'tab', tab: 'plan', inboxId: null })
  assert.deepEqual(activityTargetRequest({ kind: 'document', documentId: 'W1' }), { kind: 'document', documentId: 'W1' })
  assert.equal(documentTargetTitle('列表视图', 'W1'), '列表视图')
  assert.equal(documentTargetTitle('  列表视图  ', 'W1'), '列表视图')
  assert.equal(documentTargetTitle('   ', 'W1'), 'W1')
})
