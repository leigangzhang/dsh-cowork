/**
 * The one-time approval ledger: what an action asked for, who decided it, and
 * whether the single grant has been spent.
 *
 * The ledger is a document under `<repo>/.dsh-cowork/gates/approvals.json`. Two
 * writers share the format: this module (through the `cowork_approval_*` tools)
 * and `tools/gates/rerun.mjs` (the `heavy:rerun` subcommand, a separate
 * process). The executor creates the row with a deterministic id per action
 * round, so retrying the same command resolves to the same pending request.
 *
 * The host has no cross-session approval API: `ctx.approval` asks the answerers
 * of the session that made the call, and a dispatcher session cannot answer
 * another session's request. The plugin therefore owns this ledger and the
 * dispatcher decides through the tools. The PR records that limitation instead
 * of presenting this as host UI approval.
 */
/** The ledger format version written by both modules. */
export const APPROVAL_LEDGER_VERSION = 1

/** Every state one approval can be in; a grant is `approved` until `consumed`. */
export const APPROVAL_STATES = ['pending', 'approved', 'rejected', 'consumed'] as const

/** One approval state. */
export type ApprovalState = (typeof APPROVAL_STATES)[number]

/** One action awaiting or holding a decision. */
export interface ApprovalRequest {
  /** Deterministic id derived from the action and its arguments. */
  readonly id: string
  /** Stable action key such as `heavy-rerun:123`, the binding used for matching. */
  readonly action: string
  /** Tool that carried the action, e.g. `bash`. */
  readonly toolName: string
  /** Digest of the canonical arguments, so a different command is a different action. */
  readonly argumentsHash: string
  readonly state: ApprovalState
  readonly requestedAt: string
  readonly requestedBy?: string
  readonly reason?: string
  readonly decidedAt?: string
  readonly decidedBy?: string
  readonly note?: string
  readonly consumedAt?: string
}

/** The JSON document both writers read and write. */
export interface ApprovalLedgerDocument {
  readonly formatVersion: typeof APPROVAL_LEDGER_VERSION
  readonly requests: ApprovalRequest[]
}

/** An empty ledger. */
export function emptyApprovalLedger(): ApprovalLedgerDocument {
  return { formatVersion: APPROVAL_LEDGER_VERSION, requests: [] }
}

/**
 * Validate one parsed document.
 *
 * A malformed ledger is a real failure, not an empty one: silently forgetting a
 * pending approval would make the next attempt look unapproved and mint a
 * duplicate request. The caller turns the thrown message into a tool failure.
 */
export function parseApprovalLedger(value: unknown): ApprovalLedgerDocument {
  if (value === null || typeof value !== 'object') throw new Error('approval ledger is not an object')
  const record = value as { formatVersion?: unknown; requests?: unknown }
  if (record.formatVersion !== APPROVAL_LEDGER_VERSION) {
    throw new Error(`approval ledger formatVersion must be ${String(APPROVAL_LEDGER_VERSION)}`)
  }
  if (!Array.isArray(record.requests)) throw new Error('approval ledger requests must be an array')
  const requests = record.requests.map((entry, index) => {
    if (entry === null || typeof entry !== 'object') throw new Error(`approval ledger request ${String(index)} is not an object`)
    const row = entry as Record<string, unknown>
    for (const field of ['id', 'action', 'toolName', 'argumentsHash', 'requestedAt'] as const) {
      if (typeof row[field] !== 'string' || (row[field] as string) === '') {
        throw new Error(`approval ledger request ${String(index)} has no ${field}`)
      }
    }
    if (!APPROVAL_STATES.includes(row.state as ApprovalState)) {
      throw new Error(`approval ledger request ${String(index)} has unknown state ${String(row.state)}`)
    }
    return { ...row, state: row.state as ApprovalState } as ApprovalRequest
  })
  return { formatVersion: APPROVAL_LEDGER_VERSION, requests }
}

/** The decision a dispatcher may record. */
export type ApprovalDecision = 'allow-once' | 'reject'

/** Why a decision was refused. */
export type ApprovalDecisionProblem = 'not-found' | 'already-decided'

/** The outcome of recording one decision. */
export type ApprovalDecisionResult =
  | { readonly ok: true; readonly document: ApprovalLedgerDocument; readonly record: ApprovalRequest }
  | { readonly ok: false; readonly problem: ApprovalDecisionProblem; readonly record?: ApprovalRequest }

/**
 * Record one dispatcher decision.
 *
 * Only a `pending` row can be decided. A grant is `approved` (allowed once);
 * spending it is the executor's step through {@link consumeApproval}, so a
 * second dispatcher decision cannot re-open the same row.
 */
export function decideApproval(
  document: ApprovalLedgerDocument,
  id: string,
  decision: ApprovalDecision,
  meta: { at: string; by?: string; note?: string },
): ApprovalDecisionResult {
  const row = document.requests.find((request) => request.id === id)
  if (row === undefined) return { ok: false, problem: 'not-found' }
  if (row.state !== 'pending') return { ok: false, problem: 'already-decided', record: row }
  const record: ApprovalRequest = {
    ...row,
    state: decision === 'allow-once' ? 'approved' : 'rejected',
    decidedAt: meta.at,
    ...(meta.by === undefined ? {} : { decidedBy: meta.by }),
    ...(meta.note === undefined ? {} : { note: meta.note }),
  }
  return {
    ok: true,
    document: {
      formatVersion: APPROVAL_LEDGER_VERSION,
      requests: document.requests.map((request) => (request.id === id ? record : request)),
    },
    record,
  }
}

/** The newest approval row for one action, whatever its state. */
export function approvalForAction(
  document: ApprovalLedgerDocument,
  action: string,
): ApprovalRequest | undefined {
  for (let index = document.requests.length - 1; index >= 0; index -= 1) {
    const request = document.requests[index]
    if (request !== undefined && request.action === action) return request
  }
  return undefined
}

/** Spend one approved grant; a row in any other state is left untouched. */
export function consumeApproval(
  document: ApprovalLedgerDocument,
  id: string,
  at: string,
): { document: ApprovalLedgerDocument; record?: ApprovalRequest } {
  const row = document.requests.find((request) => request.id === id && request.state === 'approved')
  if (row === undefined) return { document }
  const record: ApprovalRequest = { ...row, state: 'consumed', consumedAt: at }
  return {
    document: {
      formatVersion: APPROVAL_LEDGER_VERSION,
      requests: document.requests.map((request) => (request.id === id ? record : request)),
    },
    record,
  }
}

/** One bounded row for the dispatcher's list output. */
export interface ApprovalSummary {
  readonly id: string
  readonly action: string
  readonly state: ApprovalState
  readonly requestedAt: string
  readonly requestedBy?: string
  readonly decidedAt?: string
  readonly note?: string
}

/** Project one record onto the bounded list output. */
export function approvalSummary(record: ApprovalRequest): ApprovalSummary {
  return {
    id: record.id,
    action: record.action,
    state: record.state,
    requestedAt: record.requestedAt,
    ...(record.requestedBy === undefined ? {} : { requestedBy: record.requestedBy }),
    ...(record.decidedAt === undefined ? {} : { decidedAt: record.decidedAt }),
    ...(record.note === undefined ? {} : { note: record.note }),
  }
}
