/**
 * Dispatcher-side tools for the one-time approval ledger.
 *
 * `cowork_approval_list` reads pending/resolved rows; `cowork_approval_decide`
 * records `allow-once` or `reject` for exactly one row. The executor
 * (`gates heavy:rerun` in another process) consumes an `approved` grant once.
 *
 * The ledger is `<repo>/.dsh-cowork/gates/approvals.json`; its format is owned
 * by `src/domains/context/approvals.ts` and mirrored by `tools/gates/rerun.mjs`
 * with the same field names. Writes take the project writer lock and replace
 * the file atomically, so a concurrent CLI request and a dispatcher decision do
 * not leave a half-written document. The lock is not shared with the CLI (a
 * bare Node process), so the ledger is single-dispatcher by design; the PR
 * records that limit.
 */
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  approvalSummary,
  decideApproval,
  emptyApprovalLedger,
  parseApprovalLedger,
} from '../domains/context/approvals.js'
import type { ApprovalDecisionResult, ApprovalLedgerDocument, ApprovalState } from '../domains/context/approvals.js'
import { isDelegatedSessionHeader } from '../domains/context/execution-policy.js'
import { readTextIfPresent, withProjectLock, writeJsonAtomic } from '../store/atomic-json.js'
import { findProjectRoot } from '../store/project-store.js'
import { failure, success } from '../platform/tool-model.js'
import type { CallerIdentity, ToolFailure } from '../platform/tool-model.js'
import { callerOf, isFailure, mapError, renderJson, toJson } from '../platform/tool-runtime.js'
import type { CoworkToolDeps } from '../platform/tool-runtime.js'
import { readSessionContext } from '../platform/session-context.js'

/** Repository-relative ledger path; the CLI owns the same location. */
export const APPROVALS_RELATIVE_PATH = '.dsh-cowork/gates/approvals.json'

/** Stable wire codes for a decision the caller is not allowed to make. */
export const APPROVAL_ERROR_CODES = Object.freeze({
  /** The row's `requestedBy` is the calling session. */
  selfDecision: 'approval/self-decision',
  /** A `【执行】` session or a delegated member may not decide an approval. */
  callerNotAllowed: 'approval/caller-not-allowed',
})

/** The slice of one caller session header the decision rule reads. */
interface ApprovalCallerSession {
  readonly id: string
  readonly header?: { readonly origin?: 'subagent'; readonly delegationDepth?: number }
}

/** The caller's session from the host envelope, when it has one. */
function callerSessionOf(exec: unknown): ApprovalCallerSession | undefined {
  const session = (exec as { agent?: { session?: unknown } } | null)?.agent?.session
  return typeof session === 'object' && session !== null ? session as ApprovalCallerSession : undefined
}

/**
 * Why this caller may not decide an approval, or `undefined`.
 *
 * The dispatcher owns approval decisions. A `【执行】` stage session and a
 * delegated AgentTeam member are the supervised sessions the execution guard
 * already treats as untrusted for merges and host control; letting them decide
 * here would make the ledger self-service. The title marker comes from the
 * host's `title` projection, the member fact from the public header.
 */
function decisionCallerFailure(exec: unknown, deps: CoworkToolDeps): ToolFailure | undefined {
  const session = callerSessionOf(exec)
  if (session === undefined) return undefined
  const reading = readSessionContext(deps.sessionProjections, session, deps)
  if (!reading.dispatcherExecution && !isDelegatedSessionHeader(session.header)) return undefined
  return failure(
    APPROVAL_ERROR_CODES.callerNotAllowed,
    'this session may not decide an approval: an execution session and an AgentTeam member stay behind the dispatcher. Report the pending approval and the action it binds to the dispatcher or the user.',
  )
}


/** The self-decision failure for one row, or `undefined`. */
function selfDecisionFailure(
  ledger: ApprovalLedgerDocument,
  requestId: string,
  sessionId: string,
): ToolFailure | undefined {
  const row = ledger.requests.find((request) => request.id === requestId)
  if (row?.requestedBy === undefined || row.requestedBy !== sessionId) return undefined
  return failure(
    APPROVAL_ERROR_CODES.selfDecision,
    `approval ${requestId} was requested by this session; the requester cannot decide its own approval. Hand the request to another session or the user.`,
  )
}

/** The failure for a decision the ledger refuses. */
function decisionFailure(requestId: string, decided: Extract<ApprovalDecisionResult, { ok: false }>): ToolFailure {
  if (decided.problem === 'not-found') {
    return failure('approval/not-found', `no approval ${requestId} in ${APPROVALS_RELATIVE_PATH}`)
  }
  return failure(
    'approval/already-decided',
    `approval ${requestId} is already ${decided.record?.state ?? 'decided'}; one approval cannot be decided or reused twice`,
  )
}

/** The project writer lock the tools already share. */
const WRITE_LOCK_RELATIVE_PATH = '.dsh-cowork/.write.lock'

/** Default and maximum rows returned by one list call. */
const LIST_DEFAULT_LIMIT = 20
const LIST_MAX_LIMIT = 50

/** Longest decision note the ledger keeps. */
const NOTE_MAX_CHARS = 500

/** One resolved ledger file. */
interface LedgerFiles {
  readonly root: string
  readonly filePath: string
  readonly lockPath: string
}

/** Resolve the repository root from the caller's cwd, then the ledger paths. */
async function ledgerFiles(caller: CallerIdentity): Promise<LedgerFiles> {
  const root = (await findProjectRoot(caller.cwd)) ?? caller.cwd
  return {
    root,
    filePath: join(root, APPROVALS_RELATIVE_PATH),
    lockPath: join(root, WRITE_LOCK_RELATIVE_PATH),
  }
}

/** Read the ledger; an absent file is an empty ledger, a malformed one a failure. */
async function readLedger(filePath: string): Promise<ApprovalLedgerDocument | ToolFailure> {
  const text = await readTextIfPresent(filePath)
  if (text === undefined) return emptyApprovalLedger()
  try {
    return parseApprovalLedger(JSON.parse(text))
  } catch (error) {
    return failure('approval/corrupt', `the approval ledger cannot be read: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Whether one requested state filter matches a row. */
function matchesState(row: ApprovalState, filter: string): boolean {
  return filter === 'all' || row === filter
}

/** Register the two approval tools. */
export function registerApprovalTools(ctx: unknown, deps: CoworkToolDeps): Array<() => void> {
  const clock = deps.clock ?? (() => new Date())
  const host = ctx as { tools: { register(definition: ToolDefinition): () => void } }
  const disposers: Array<() => void> = []

  disposers.push(host.tools.register(defineTool({
    name: 'cowork_approval_list',
    description:
      'List one-time approval requests from .dsh-cowork/gates/approvals.json. Defaults to pending rows. A dispatcher reads this before deciding a heavy rerun or another guarded action.',
    parameters: {
      state: {
        type: 'string',
        enum: ['pending', 'approved', 'rejected', 'consumed', 'all'],
        description: 'State filter; defaults to pending.',
      },
      limit: { type: 'integer', description: `Maximum rows, 1..${String(LIST_MAX_LIMIT)} (default ${String(LIST_DEFAULT_LIMIT)}).` },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    execute: async (args, exec) => {
      const caller = callerOf(exec)
      if (isFailure(caller)) return toJson(caller)
      // The tool's parameter schema fixes the vocabulary; the body only has to
      // read the chosen state.
      const requestedState = typeof args.state === 'string' ? args.state : 'pending'
      const requestedLimit = typeof args.limit === 'number' && Number.isSafeInteger(args.limit) ? args.limit : LIST_DEFAULT_LIMIT
      const limit = Math.min(Math.max(requestedLimit, 1), LIST_MAX_LIMIT)
      try {
        const files = await ledgerFiles(caller)
        const ledger = await readLedger(files.filePath)
        if (isFailure(ledger)) return toJson(ledger)
        const matching = ledger.requests
          .filter((request) => matchesState(request.state, requestedState))
          .sort((left, right) => right.requestedAt.localeCompare(left.requestedAt))
        return toJson(success({
          root: files.root,
          file: APPROVALS_RELATIVE_PATH,
          state: requestedState,
          count: matching.length,
          approvals: matching.slice(0, limit).map(approvalSummary),
        }))
      } catch (error) {
        return toJson(mapError(error))
      }
    },
  })))

  disposers.push(host.tools.register(defineTool({
    name: 'cowork_approval_decide',
    description:
      'Decide exactly one pending one-time approval: allow-once (spendable by the same action only, once) or reject. The dispatcher uses this for a heavy rerun that needs approval; the host has no cross-session approval API.',
    parameters: {
      requestId: { type: 'string', required: true, description: 'The approval id from cowork_approval_list.' },
      decision: {
        type: 'string',
        required: true,
        enum: ['allow-once', 'reject'],
        description: 'allow-once releases the bound action once; reject refuses it.',
      },
      note: { type: 'string', description: `Optional note kept with the decision (at most ${String(NOTE_MAX_CHARS)} characters).` },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    execute: async (args, exec) => {
      const caller = callerOf(exec)
      if (isFailure(caller)) return toJson(caller)
      const callerFailure = decisionCallerFailure(exec, deps)
      if (callerFailure !== undefined) return toJson(callerFailure)
      const requestId = typeof args.requestId === 'string' ? args.requestId.trim() : ''
      if (requestId === '') return toJson(failure('approval/invalid', 'requestId must not be empty'))
      // The parameter schema fixes the two decisions.
      const decision = args.decision
      const note = typeof args.note === 'string' && args.note.trim() !== '' ? args.note.trim().slice(0, NOTE_MAX_CHARS) : undefined
      try {
        const files = await ledgerFiles(caller)
        const outcome = await withProjectLock(files.lockPath, async () => {
          const ledger = await readLedger(files.filePath)
          if (isFailure(ledger)) return ledger
          // PC4: one decision answers one request, and the requester cannot
          // answer its own request; otherwise the dispatcher boundary collapses.
          const selfDecision = selfDecisionFailure(ledger, requestId, caller.sessionId)
          if (selfDecision !== undefined) return selfDecision
          const decided = decideApproval(ledger, requestId, decision, {
            at: clock().toISOString(),
            by: caller.sessionId,
            ...(note === undefined ? {} : { note }),
          })
          if (!decided.ok) return decisionFailure(requestId, decided)
          await writeJsonAtomic(files.filePath, decided.document)
          return success({ root: files.root, file: APPROVALS_RELATIVE_PATH, approval: approvalSummary(decided.record) })
        })
        return toJson(outcome)
      } catch (error) {
        return toJson(failure('approval/write-failed', error instanceof Error ? error.message : String(error)))
      }
    },
  })))

  return disposers
}
