import assert from 'node:assert/strict'
import test from 'node:test'
import { archivedMismatch, canArchive, decideSyncField } from '../../tools/itsaplan/sync-rules.mjs'

// The reference classifies board values by their allowed sources, independently
// of the implementation's ordered comparisons.
function archiveReference({ board, target, confirmed, superseded }, waiting) {
  const basis = confirmed !== null ? 'confirmed' : 'target'
  const value = confirmed ?? (waiting || superseded ? target : null)
  const warning = value === null || value === board ? null : { board, reference: value, basis }
  return { action: 'skip', reason: 'archived', warning }
}

function allowedValues(confirmed, waiting) {
  const accepted = new Map([[confirmed, confirmed === null ? 'first_write' : 'confirmed_baseline']])
  if (waiting !== null && !accepted.has(waiting)) accepted.set(waiting, 'pending_confirmed')
  return accepted
}

function expectedChange(board, target, confirmed, waiting) {
  if (target === board) {
    return { action: 'confirm', reason: waiting && waiting !== target ? 'confirm_supersede' : 'already_equal' }
  }
  const accepted = allowedValues(confirmed, waiting)
  if (accepted.has(board)) return { action: 'write', reason: accepted.get(board) }
  return { action: 'drift', reason: 'unexpected_board' }
}

function reference(input) {
  const { field, board, target, confirmed, pending, sentAt, archived, finishColumn } = input
  const waiting = sentAt === null ? null : pending
  if (archived) return archiveReference(input, waiting)
  if (target === null) return { action: 'skip', reason: 'no_target' }
  if (field === 'column' && board === finishColumn && target !== finishColumn) {
    return { action: 'drift', reason: 'finish_regression' }
  }
  return expectedChange(board, target, confirmed, waiting)
}

function compare(input) {
  const { warning, ...expected } = reference(input)
  assert.deepEqual(decideSyncField(input), expected, JSON.stringify(input))
  if (input.archived) assert.deepEqual(archivedMismatch(input), warning, JSON.stringify(input))
}

const values = [null, 'A', 'B', 'F', 'D']

function* combinations() {
  const axes = [values, values, values, values, values, [null, 0], [true, false], ['column', 'review']]
  let combinations = [[]]
  for (const axis of axes) combinations = combinations.flatMap((row) => axis.map((v) => [...row, v]))
  for (const [board, target, confirmed, pending, superseded, sentAt, archived, field] of combinations) {
    yield { board, target, confirmed, pending, superseded, sentAt, archived, field, finishColumn: 'F' }
  }
}

test('sync decision and archive references agree for every equality pattern', (t) => {
  let count = 0
  for (const input of combinations()) {
    compare(input)
    count += 1
  }
  assert.equal(count, 25_000)
  t.diagnostic(`decision cases: ${count}`)
})

test('sync decision keeps first writes, late replies, manual edits and Finish regression distinct', () => {
  const input = { field: 'column', finishColumn: 'F', target: 'A', pending: 'B', sentAt: 0 }
  assert.equal(decideSyncField({ ...input, board: null }).reason, 'first_write')
  assert.equal(decideSyncField({ ...input, board: 'B' }).reason, 'pending_confirmed')
  assert.equal(decideSyncField({ ...input, board: 'D', target: 'B' }).action, 'drift')
  assert.equal(decideSyncField({ ...input, board: 'F', confirmed: 'F', pending: 'F' }).action, 'drift')
  assert.equal(decideSyncField({ ...input, board: 'B', sentAt: null }).action, 'drift')
  assert.equal(decideSyncField({ ...input, board: 'B', superseded: 'B', pending: null }).action, 'drift')
})

test('archive requires only non-column targets to match', () => {
  const column = { field: 'column', board: 'A', target: 'D' }
  const review = { field: 'review', board: 'A', target: 'A' }
  const skipped = { field: 'dueDate', board: 'B', target: null }
  assert.equal(canArchive([column, review, skipped]), true)
  assert.equal(canArchive([column, { ...review, board: 'B' }, skipped]), false)
})

test('sync preview sequences agree with the reference across repeated reads and manual edits', (t) => {
  let seed = 72
  const pick = (items) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return items[Math.floor(seed / 2 ** 32 * items.length)]
  }
  const count = process.env.PLAN_SYNC_FULL === '1' ? 1000 : 100
  for (let group = 0; group < count; group += 1) {
    const input = { field: pick(['column', 'review']), finishColumn: 'F', confirmed: null, pending: null,
      superseded: null, sentAt: null, board: null, archived: false }
    for (let step = 0; step < 20; step += 1) {
      input.target = pick(values)
      input.board = pick([...values, input.pending, input.confirmed, input.target])
      input.archived = pick([true, false])
      compare(input)
      const action = reference(input).action
      if (action === 'confirm') Object.assign(input, { confirmed: input.target, pending: null, sentAt: null })
      if (action === 'write') Object.assign(input, { superseded: input.pending, pending: input.target, sentAt: step })
    }
  }
  t.diagnostic(`preview groups: ${count}`)
})
