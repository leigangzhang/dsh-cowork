#!/usr/bin/env node
/**
 * `gates heavy:rerun`: the one counted entry point for rerunning a heavy run.
 *
 * Rule (contract PC5): one GitHub run may be rerun directly once. The second
 * rerun of the same run id needs a one-time approval created by this command,
 * decided by the dispatcher through `cowork_approval_list` /
 * `cowork_approval_decide`, and bound to this run id. The grant is spent by the
 * next attempt, so it cannot be reused for another run or a third rerun.
 *
 * Two documents under `<repo>/.dsh-cowork/gates/`:
 *
 * - `heavy-reruns.json` — `{formatVersion: 1, runs: {[runId]: {reruns,
 *   updatedAt}}}`; this command is the only writer.
 * - `approvals.json` — the shared one-time approval ledger. Its field names are
 *   owned by `src/domains/context/approvals.ts`; this module mirrors them so a
 *   dispatcher tool (a different process) can read and decide the row.
 *   `id` is `appr-<sha256(action + round)[0..16]>`; a retried command resolves
 *   to the same pending row, and a spent/refused round creates a new id.
 *
 * A direct `gh run rerun` bypasses the counter; the plugin's execution guard
 * refuses it, and this command is the alternative the refusal names.
 */
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** Direct reruns one run id may receive before an approval is required. */
export const HEAVY_RERUN_DIRECT_LIMIT = 1

/** Repository-relative state paths, shared with the dispatcher tools. */
export const RERUN_STATE_RELATIVE_PATH = '.dsh-cowork/gates/heavy-reruns.json'
export const APPROVALS_RELATIVE_PATH = '.dsh-cowork/gates/approvals.json'

/** The approval ledger format both writers use. */
const APPROVAL_FORMAT_VERSION = 1

/** The run counter format this command writes. */
const RERUN_FORMAT_VERSION = 1

/** Timeout for one `gh` rerun call, in milliseconds. */
const GH_TIMEOUT_MS = 120_000

/** SHA-256 hex of one string. */
function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** The stable action key one run id binds to. */
export function actionForRun(runId) {
  return `heavy-rerun:${runId}`
}

/** Resolve one repository-relative path from the repository root. */
function statePath(repoPath, relativePath) {
  return join(resolve(repoPath), ...relativePath.split('/'))
}

/** Read one JSON file, or `undefined` when it does not exist. */
function readJson(path) {
  if (!existsSync(path)) return undefined
  return JSON.parse(readFileSync(path, 'utf8'))
}

/** Replace one file atomically (sibling temp, then rename). */
function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, path)
}

/** An empty run counter. */
function emptyRerunState() {
  return { formatVersion: RERUN_FORMAT_VERSION, runs: {} }
}

/** Read the run counter; a malformed document is an error, not an empty one. */
export function readRerunState(repoPath) {
  const parsed = readJson(statePath(repoPath, RERUN_STATE_RELATIVE_PATH))
  if (parsed === undefined) return emptyRerunState()
  if (parsed === null || typeof parsed !== 'object' || parsed.formatVersion !== RERUN_FORMAT_VERSION) {
    throw new Error(`${RERUN_STATE_RELATIVE_PATH} is not a formatVersion ${String(RERUN_FORMAT_VERSION)} document`)
  }
  if (parsed.runs === null || typeof parsed.runs !== 'object' || Array.isArray(parsed.runs)) {
    throw new Error(`${RERUN_STATE_RELATIVE_PATH}.runs must be an object`)
  }
  return parsed
}

/** Read the approval ledger; absent means empty, malformed throws. */
export function readApprovals(repoPath) {
  const parsed = readJson(statePath(repoPath, APPROVALS_RELATIVE_PATH))
  if (parsed === undefined) return { formatVersion: APPROVAL_FORMAT_VERSION, requests: [] }
  if (parsed === null || typeof parsed !== 'object' || parsed.formatVersion !== APPROVAL_FORMAT_VERSION) {
    throw new Error(`${APPROVALS_RELATIVE_PATH} is not a formatVersion ${String(APPROVAL_FORMAT_VERSION)} document`)
  }
  if (!Array.isArray(parsed.requests)) throw new Error(`${APPROVALS_RELATIVE_PATH}.requests must be an array`)
  return parsed
}

/** How many times this command has rerun one run id. */
export function rerunCount(state, runId) {
  const row = state.runs[runId]
  return row !== undefined && Number.isSafeInteger(row.reruns) && row.reruns > 0 ? row.reruns : 0
}

/** The newest approval row for one action. */
function latestApproval(approvals, action) {
  for (let index = approvals.requests.length - 1; index >= 0; index -= 1) {
    if (approvals.requests[index].action === action) return approvals.requests[index]
  }
  return undefined
}

/**
 * Create the pending approval for one action round, or return the existing row.
 *
 * The round number is the action's row count, so retrying while the row is
 * pending returns the same id, while a new attempt after a consumed or refused
 * grant mints a new id instead of reopening a spent one.
 */
function requestApproval(repoPath, action, now) {
  const approvals = readApprovals(repoPath)
  const existing = latestApproval(approvals, action)
  // A pending, approved, or rejected row is the current round; only a spent
  // grant (or no row at all) opens the next round.
  if (existing !== undefined && existing.state !== 'consumed') return existing
  const round = approvals.requests.filter((row) => row.action === action).length + 1
  const argumentsHash = sha256(`${action}#${String(round)}`)
  const row = {
    id: `appr-${sha256(`${action}\u0000${argumentsHash}`).slice(0, 16)}`,
    action,
    toolName: 'bash',
    argumentsHash,
    state: 'pending',
    requestedAt: now().toISOString(),
    requestedBy: 'gates:heavy:rerun',
    reason: `heavy run ${action.slice('heavy-rerun:'.length)} already rerun directly once; a second rerun needs one-time approval`,
  }
  approvals.requests.push(row)
  writeJson(statePath(repoPath, APPROVALS_RELATIVE_PATH), approvals)
  return row
}

/** Mark one approved row spent; returns the updated row or `undefined`. */
function consumeApproval(repoPath, id, now) {
  const approvals = readApprovals(repoPath)
  const row = approvals.requests.find((candidate) => candidate.id === id && candidate.state === 'approved')
  if (row === undefined) return undefined
  const consumed = { ...row, state: 'consumed', consumedAt: now().toISOString() }
  approvals.requests = approvals.requests.map((candidate) => (candidate.id === id ? consumed : candidate))
  writeJson(statePath(repoPath, APPROVALS_RELATIVE_PATH), approvals)
  return consumed
}

/** The default `gh` spawn; tests inject their own. */
function defaultSpawn(command, args, options) {
  return spawnSync(command, args, options)
}

/** The message for one non-zero `gh` exit. */
function ghFailureMessage(runId, result) {
  const detail = typeof result.stderr === 'string' && result.stderr.trim() !== ''
    ? result.stderr.trim()
    : typeof result.stdout === 'string' ? result.stdout.trim() : ''
  return `gh run rerun ${runId} exited ${String(result.status)}${detail === '' ? '' : `: ${detail}`}`
}

/** Run `gh run rerun <id>` and report the outcome as a value. */
function rerunWithGh(runId, spawn) {
  let result
  try {
    result = spawn('gh', ['run', 'rerun', runId], {
      encoding: 'utf8',
      timeout: GH_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    })
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
  if (result.error !== undefined) return { ok: false, message: result.error.message }
  if (result.status !== 0) return { ok: false, message: ghFailureMessage(runId, result) }
  return { ok: true, message: (typeof result.stdout === 'string' ? result.stdout : '').trim() }
}

/**
 * The error outcome when the round's approval was decided by its requester.
 *
 * This is the executor's second line of defense: `cowork_approval_decide`
 * already rejects a self-decision, and a hand-edited ledger row must not fund a
 * rerun either.
 */
function selfDecisionError(approval) {
  if (approval.state !== 'approved') return undefined
  if (approval.requestedBy === undefined || approval.decidedBy !== approval.requestedBy) return undefined
  return {
    status: 'error',
    message: `approval ${approval.id} was decided by its requester (${approval.requestedBy}); a self-decision cannot release a rerun`,
  }
}

/**
 * The approval clearance for one attempt.
 *
 * Below the direct limit no approval is involved. Above it the current round's
 * row decides: a pending/rejected row stops the attempt, an approved row is
 * spent here (before `gh`) so one grant can never fund two reruns, and a
 * consumed row opens a new round. A self-decided row is an error, not a grant.
 */
function clearanceFor(repoPath, action, reruns, now) {
  if (reruns < HEAVY_RERUN_DIRECT_LIMIT) return { status: 'ready' }
  let approval
  try {
    approval = requestApproval(repoPath, action, now)
  } catch (error) {
    return { status: 'error', message: error instanceof Error ? error.message : String(error) }
  }
  const selfDecision = selfDecisionError(approval)
  if (selfDecision !== undefined) return selfDecision
  if (approval.state === 'approved') {
    try {
      consumeApproval(repoPath, approval.id, now)
    } catch (error) {
      return { status: 'error', message: error instanceof Error ? error.message : String(error) }
    }
    return { status: 'ready' }
  }
  return {
    status: approval.state === 'rejected' ? 'rejected' : 'approval-required',
    requestId: approval.id,
  }
}

/** Run the counted `gh` call and record the new count on success. */
function rerunAndCount(repoPath, runId, state, reruns, spawn, now) {
  const gh = rerunWithGh(runId, spawn)
  if (!gh.ok) {
    const spent = reruns >= HEAVY_RERUN_DIRECT_LIMIT ? ' (the one-time approval was spent by this attempt)' : ''
    return { status: 'error', runId, message: `${gh.message}${spent}` }
  }
  const next = {
    ...state,
    runs: {
      ...state.runs,
      [runId]: { reruns: reruns + 1, updatedAt: now().toISOString() },
    },
  }
  try {
    writeJson(statePath(repoPath, RERUN_STATE_RELATIVE_PATH), next)
  } catch (error) {
    return { status: 'error', runId, message: error instanceof Error ? error.message : String(error) }
  }
  return { status: 'rerun', runId, reruns: reruns + 1, maxDirect: HEAVY_RERUN_DIRECT_LIMIT }
}

/**
 * Execute one `heavy:rerun` request.
 *
 * Statuses the caller maps to exit codes:
 * - `rerun` — the rerun was requested; `reruns` is the new count;
 * - `approval-required` — a pending one-time approval exists, no rerun happened;
 * - `rejected` — the dispatcher refused the latest request, no rerun happened;
 * - `error` — the state or `gh` failed; `message` says why.
 */
export function runHeavyRerun(options) {
  const repoPath = options.repoPath ?? process.cwd()
  const runId = String(options.runId ?? '').trim()
  const now = options.now ?? (() => new Date())
  const spawn = options.spawn ?? defaultSpawn
  if (!/^\d+$/u.test(runId)) return { status: 'error', message: `run id must be numeric, got ${JSON.stringify(runId)}` }

  let state
  try {
    state = readRerunState(repoPath)
  } catch (error) {
    return { status: 'error', message: error instanceof Error ? error.message : String(error) }
  }
  const reruns = rerunCount(state, runId)
  const clearance = clearanceFor(repoPath, actionForRun(runId), reruns, now)
  if (clearance.status !== 'ready') {
    return clearance.status === 'error'
      ? clearance
      : { ...clearance, runId, reruns }
  }
  return rerunAndCount(repoPath, runId, state, reruns, spawn, now)
}

/** Render one result for the CLI's human output. */
export function describeHeavyRerun(result) {
  switch (result.status) {
    case 'rerun':
      return `heavy:rerun ${result.runId}: requested a rerun (recorded reruns: ${String(result.reruns)}; direct limit ${String(result.maxDirect)}).`
    case 'approval-required':
      return `heavy:rerun ${result.runId}: a second rerun needs one-time approval; pending request ${result.requestId}. `
        + 'Dispatcher: cowork_approval_list, then cowork_approval_decide {decision: "allow-once"}, then retry this command. '
        + 'The approval is bound to this run id and is spent by one rerun.'
    case 'rejected':
      return `heavy:rerun ${result.runId}: the dispatcher rejected approval ${result.requestId}; no rerun was requested. Report the refusal instead of retrying.`
    case 'error':
      return `heavy:rerun failed: ${result.message}`
    default:
      return `heavy:rerun: unknown result ${String(result.status)}`
  }
}
