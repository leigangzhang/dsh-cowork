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
  APPROVAL_STATES,
  approvalSummary,
  decideApproval,
  emptyApprovalLedger,
  parseApprovalLedger,
} from '../domains/context/approvals.js'
import type { ApprovalLedgerDocument, ApprovalState } from '../domains/context/approvals.js'
import { readTextIfPresent, withProjectLock, writeJsonAtomic } from '../store/atomic-json.js'
import { findProjectRoot } from '../store/project-store.js'
import { failure, success } from '../platform/tool-model.js'
import type { CallerIdentity, ToolFailure } from '../platform/tool-model.js'
import { callerOf, isFailure, mapError, renderJson, toJson } from '../platform/tool-runtime.js'
import type { CoworkToolDeps } from '../platform/tool-runtime.js'

/** Repository-relative ledger path; the CLI owns the same location. */
export const APPROVALS_RELATIVE_PATH = '.dsh-cowork/gates/approvals.json'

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
          const decided = decideApproval(ledger, requestId, decision, {
            at: clock().toISOString(),
            by: caller.sessionId,
            ...(note === undefined ? {} : { note }),
          })
          if (!decided.ok) {
            if (decided.problem === 'not-found') {
              return failure('approval/not-found', `no approval ${requestId} in ${APPROVALS_RELATIVE_PATH}`)
            }
            return failure(
              'approval/already-decided',
              `approval ${requestId} is already ${decided.record?.state ?? 'decided'}; one approval cannot be decided or reused twice`,
            )
          }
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

/** Re-exported for the subsystem page and tests that pin the accepted states. */
export { APPROVAL_STATES }
