/**
 * Behavior tests for the one-time approval document.
 *
 * The subject is PC4's binding: a decision names one row, an `allow-once`
 * decision becomes an `approved` grant, spending it is a separate step, and a
 * spent or refused row cannot be decided again. The executor writes the rows;
 * these tests pin the dispatcher-side view of the same document.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const {
  APPROVAL_LEDGER_VERSION,
  approvalForAction,
  approvalSummary,
  consumeApproval,
  decideApproval,
  emptyApprovalLedger,
  parseApprovalLedger,
} = await import('../../../src/domains/context/approvals.ts')

/** One pending row as the executor writes it. */
function pendingRow(overrides = {}) {
  return {
    id: 'appr-a',
    action: 'heavy-rerun:123',
    toolName: 'bash',
    argumentsHash: 'a'.repeat(64),
    state: 'pending',
    requestedAt: '2026-12-07T10:00:00.000Z',
    requestedBy: 'gates:heavy:rerun',
    reason: 'second rerun',
    ...overrides,
  }
}

/** A ledger with the given rows. */
function ledgerOf(...rows) {
  return { formatVersion: APPROVAL_LEDGER_VERSION, requests: rows }
}

test('an empty or valid document parses; malformed documents are refused', () => {
  assert.deepEqual(parseApprovalLedger(emptyApprovalLedger()), emptyApprovalLedger())
  assert.equal(parseApprovalLedger(ledgerOf(pendingRow())).requests.length, 1)

  assert.throws(() => parseApprovalLedger(null), /not an object/u)
  assert.throws(() => parseApprovalLedger({ formatVersion: 2, requests: [] }), /formatVersion/u)
  assert.throws(() => parseApprovalLedger({ formatVersion: 1, requests: 'x' }), /must be an array/u)
  assert.throws(() => parseApprovalLedger({ formatVersion: 1, requests: [null] }), /not an object/u)
  assert.throws(() => parseApprovalLedger(ledgerOf(pendingRow({ id: '' }))), /has no id/u)
  assert.throws(() => parseApprovalLedger(ledgerOf(pendingRow({ state: 'maybe' }))), /unknown state/u)
})

test('allow-once moves a pending row to an approved grant', () => {
  const decided = decideApproval(ledgerOf(pendingRow()), 'appr-a', 'allow-once', {
    at: '2026-12-07T11:00:00.000Z',
    by: 'session-dispatcher',
    note: 'one rerun',
  })
  assert.equal(decided.ok, true)
  assert.equal(decided.record.state, 'approved')
  assert.equal(decided.record.decidedBy, 'session-dispatcher')
  assert.equal(decided.record.note, 'one rerun')
  assert.equal(decided.document.requests[0].state, 'approved')
})

test('reject moves a pending row to a refused one', () => {
  const decided = decideApproval(ledgerOf(pendingRow()), 'appr-a', 'reject', { at: '2026-12-07T11:00:00.000Z' })
  assert.equal(decided.ok, true)
  assert.equal(decided.record.state, 'rejected')
})

test('one approval cannot be decided or reused twice', () => {
  const first = decideApproval(ledgerOf(pendingRow()), 'appr-a', 'allow-once', { at: 'now' })
  assert.equal(first.ok, true)
  const second = decideApproval(first.document, 'appr-a', 'allow-once', { at: 'later' })
  assert.deepEqual(second, { ok: false, problem: 'already-decided', record: first.record })
  const missing = decideApproval(first.document, 'appr-unknown', 'allow-once', { at: 'later' })
  assert.equal(missing.ok, false)
  assert.equal(missing.problem, 'not-found')
})

test('a grant is spent once and only from the approved state', () => {
  const approved = decideApproval(ledgerOf(pendingRow()), 'appr-a', 'allow-once', { at: 'now' })
  assert.equal(approved.ok, true)
  const spent = consumeApproval(approved.document, 'appr-a', '2026-12-07T12:00:00.000Z')
  assert.equal(spent.record?.state, 'consumed')
  assert.equal(spent.record?.consumedAt, '2026-12-07T12:00:00.000Z')
  const again = consumeApproval(spent.document, 'appr-a', 'later')
  assert.equal(again.record, undefined)
  assert.equal(again.document.requests[0].state, 'consumed')
})

test('a pending row is not spendable', () => {
  const result = consumeApproval(ledgerOf(pendingRow()), 'appr-a', 'now')
  assert.equal(result.record, undefined)
  assert.equal(result.document.requests[0].state, 'pending')
})

test('an approval for one action does not bind another action', () => {
  const document = ledgerOf(
    pendingRow({ id: 'appr-a', action: 'heavy-rerun:123' }),
    pendingRow({ id: 'appr-b', action: 'heavy-rerun:456' }),
  )
  const decided = decideApproval(document, 'appr-a', 'allow-once', { at: 'now' })
  assert.equal(decided.ok, true)
  assert.equal(approvalForAction(decided.document, 'heavy-rerun:123')?.state, 'approved')
  assert.equal(approvalForAction(decided.document, 'heavy-rerun:456')?.state, 'pending')
  assert.equal(approvalForAction(decided.document, 'heavy-rerun:789'), undefined)
})

test('the newest row for an action is the one presented', () => {
  const document = ledgerOf(
    pendingRow({ id: 'appr-old', requestedAt: '2026-12-07T09:00:00.000Z' }),
    pendingRow({ id: 'appr-new', requestedAt: '2026-12-07T10:00:00.000Z' }),
  )
  assert.equal(approvalForAction(document, 'heavy-rerun:123')?.id, 'appr-new')
})

test('a decision without a decider or a note leaves those fields absent', () => {
  const decided = decideApproval(ledgerOf(pendingRow()), 'appr-a', 'reject', { at: 'now' })
  assert.equal(decided.ok, true)
  // Absent optional metadata stays off the row instead of becoming an
  // explicit `undefined`, so the record round-trips through JSON unchanged.
  assert.equal('decidedBy' in decided.record, false)
  assert.equal('note' in decided.record, false)
})

test('spending one grant leaves the other pending and approved rows untouched', () => {
  const document = ledgerOf(
    pendingRow({ id: 'appr-a', action: 'heavy-rerun:123' }),
    pendingRow({ id: 'appr-b', action: 'heavy-rerun:456', state: 'approved', decidedAt: '2026-12-07T11:00:00.000Z' }),
  )
  const spent = consumeApproval(document, 'appr-b', '2026-12-07T12:00:00.000Z')
  assert.equal(spent.document.requests[0].id, 'appr-a')
  assert.equal(spent.document.requests[0].state, 'pending', 'the unrelated request is not touched')
  assert.equal(spent.document.requests[1].state, 'consumed')
})

test('a summary keeps only the dispatcher-facing fields', () => {
  const summary = approvalSummary(pendingRow({ decidedAt: undefined }))
  assert.deepEqual(summary, {
    id: 'appr-a',
    action: 'heavy-rerun:123',
    state: 'pending',
    requestedAt: '2026-12-07T10:00:00.000Z',
    requestedBy: 'gates:heavy:rerun',
  })
})

test('a summary omits absent optional fields and keeps the present ones', () => {
  const bare = {
    id: 'appr-a',
    action: 'heavy-rerun:123',
    toolName: 'bash',
    argumentsHash: 'a'.repeat(64),
    state: 'pending',
    requestedAt: '2026-12-07T10:00:00.000Z',
  }
  assert.deepEqual(approvalSummary(bare), {
    id: 'appr-a',
    action: 'heavy-rerun:123',
    state: 'pending',
    requestedAt: '2026-12-07T10:00:00.000Z',
  })

  assert.deepEqual(
    approvalSummary({
      ...bare,
      requestedBy: 'session-dispatcher',
      decidedAt: '2026-12-07T11:00:00.000Z',
      note: 'one rerun',
    }),
    {
      id: 'appr-a',
      action: 'heavy-rerun:123',
      state: 'pending',
      requestedAt: '2026-12-07T10:00:00.000Z',
      requestedBy: 'session-dispatcher',
      decidedAt: '2026-12-07T11:00:00.000Z',
      note: 'one rerun',
    },
  )
})
