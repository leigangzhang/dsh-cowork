/**
 * SessionHost over the real DSH host (PLAN-V0.7 L7, probes P2-a and P4).
 *
 * The plan core never touches a host API: this adapter turns `sessionController`
 * listings and prompts, the `session/event` stream, `sessionQuery` cold reads,
 * and the workspace registry into the {@link SessionHost} port. Three host
 * facts shape it:
 *
 * - A cold session's `session/list` row is `running: false` with no last-event
 *   time. `lastEventAt` therefore comes only from events this process observed;
 *   a cold session reports `null`, so the watchdog cannot read a restart as
 *   "silent idle" (P2-a).
 * - Pending approvals are process-local: the adapter folds `approval/asked` /
 *   `approval/decided` through the pure approval tracker. A restarted process
 *   starts empty, so an orphan `approval/asked` from before the restart is not
 *   a pending approval (P2-a).
 * - Recent tool calls have no host API: the adapter folds `tool/call` and
 *   `tool/result` from `session/event` and lazy-seeds a cold session through
 *   `sessionQuery.load` (P4). `writtenPaths` comes from fs tool `meta.diffs`;
 *   files written by bash are not visible here (see the L7 decision record).
 *
 * Topic sessions are native DSH sessions created only through
 * `sessionController.create`; their working directory is a per-topic clone at
 * `.dsh-cowork/topics/<topicId>` on branch `cowork/topic-<topicId>` (R9 stage
 * 2). A rotation creates a new session in the same clone.
 */
import { randomUUID } from 'node:crypto'
import { isAbsolute, relative, sep } from 'node:path'
import type { IsoTime, SessionId, TopicId } from '../protocol/index.js'
import {
  EMPTY_APPROVALS,
  foldApprovalSignal,
  pendingApproval,
  pendingApprovalSince,
  type ApprovalTrackerState,
} from '../domains/plan/approval-tracker.js'
import type {
  DeliveryMode,
  ObservedSession,
  SessionHost,
  SessionToolCall,
} from '../domains/plan/ports.js'
import { CHECKOUT_ERROR, createCheckout, nodeGitRunner } from '../domains/isolation/checkout.js'
import type { GitRunner } from '../domains/isolation/checkout.js'
import { topicBranch, topicIsolationTarget } from '../domains/isolation/merge-main.js'

/** The preset every plan topic session runs. */
const TOPIC_PRESET = 'cowork-topic'
/** Most tool calls retained per session, matching the watchdog's 50-call window. */
const TOOL_CALL_WINDOW = 50
/** Tail of a tool result kept for policy checks; inspection never echoes it. */
const TOOL_OUTPUT_MAX_CHARS = 500
/** Tool whose `arguments.command` is the shell command string. */
const SHELL_TOOL_NAME = 'bash'
/** The host's bash result marker carrying the exit code. */
const EXIT_CODE_MARKER = /\[exit code: (-?\d+)\]/

/** One session list row as the installed host actually returns it. */
export interface HostSessionRow {
  readonly sessionId: string
  readonly running?: boolean
  readonly agentAvailable?: boolean
  readonly cwd?: string
  readonly updatedAt?: number
  readonly projections?: { readonly values?: Readonly<Record<string, unknown>> }
}

/** The session controller slice the adapter uses. */
export interface HostSessionController {
  list(request?: Record<string, unknown>): Promise<{ readonly items?: readonly HostSessionRow[] } | readonly HostSessionRow[]>
  create(request: {
    readonly workspaceId?: string
    readonly cwd?: string
    readonly sessionId?: string
    readonly agentPreset?: string
  }): Promise<{ readonly sessionId: string; readonly agentPreset?: string }>
  rename(request: { readonly sessionId: string; readonly title: string }): Promise<{ readonly title: string }>
  prompt(request: {
    readonly requestId: string
    readonly sessionId: string
    readonly mode: DeliveryMode
    readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  }, signal: AbortSignal): Promise<{ readonly accepted: boolean }>
  updateQueue?(request: {
    readonly sessionId: string
    readonly itemId: string
    readonly action: { readonly kind: 'remove' }
  }): Promise<{ readonly accepted: boolean }>
}

/** The workspace registry slice the adapter uses. */
export interface HostWorkspaceRegistry {
  readonly archivedSessionIds?: readonly string[]
  resolveByPath(path: string): Promise<{ readonly id: string } | undefined> | { readonly id: string } | undefined
  create(path: string, title: string): Promise<{ readonly id: string }> | { readonly id: string }
  archiveSession(sessionId: string): Promise<void> | void
}

/** One session event as the adapter reads it. */
export interface HostSessionEvent {
  readonly type: string
  readonly time?: number
  readonly data?: unknown
}

/** The cold-read slice of `sessionQuery`. */
export interface HostSessionQuery {
  load(sessionId: string): Promise<{ readonly events?: readonly HostSessionEvent[] }>
}

/** The live-agent slice used for silent injection and wake-delivery state. */
export interface HostAgents {
  get?(sessionId: string): { inject?(message: unknown): void } | undefined
}

/** Everything the adapter reads from the host. */
export interface PlanSessionHostDeps {
  readonly repoPath: string
  readonly sessionController: HostSessionController
  readonly workspaceRegistry: HostWorkspaceRegistry
  readonly sessionQuery?: HostSessionQuery
  readonly agents?: HostAgents
  readonly masterSessionId: () => string | null
  /** Subscribe to `session/event`; the returned function releases the listener. */
  readonly onSessionEvent: (listener: (session: { readonly id: string }, event: HostSessionEvent) => void) => () => void
  readonly runGit?: GitRunner
  readonly log?: (message: string) => void
  readonly createRequestId?: () => string
  readonly createTitle?: () => string
}

/** One tracked (possibly unfinished) tool call. */
interface TrackedCall {
  readonly callId: string
  readonly at: IsoTime
  readonly tool: string
  readonly command: string | null
  exitCode: number | null
  writtenPaths: readonly string[]
  output: string
}

/** Per-session state the event fold owns. */
interface SessionTrack {
  readonly calls: TrackedCall[]
  lastEventAt: IsoTime | null
  seeded: boolean
}

/** The SessionHost plus the event-stream attachment the fiber disposes. */
export interface PlanSessionHost extends SessionHost {
  /** Start folding `session/event`; the returned disposer is idempotent. */
  attach(): () => void
}

/** Read a plain object field without trusting its shape. */
function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

/** A finite number, or null. */
function numberOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** ISO time from the host epoch milliseconds. */
function isoOf(ms: unknown): IsoTime {
  return new Date(typeof ms === 'number' && Number.isFinite(ms) ? ms : Date.now()).toISOString()
}

/** The shell command a tool call names, or null for every non-shell tool. */
function commandOf(tool: string, rawArguments: unknown): string | null {
  if (tool !== SHELL_TOOL_NAME || typeof rawArguments !== 'string') return null
  try {
    const parsed = recordOf(JSON.parse(rawArguments))
    return typeof parsed?.command === 'string' ? parsed.command : null
  } catch {
    return null
  }
}

/** Join the text blocks of one tool result message and keep only its tail. */
function resultTextOf(message: unknown): string {
  const record = recordOf(message)
  const content = record?.content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    const entry = recordOf(block)
    if (entry?.type === 'text' && typeof entry.text === 'string') parts.push(entry.text)
  }
  const text = parts.join('\n')
  return text.length > TOOL_OUTPUT_MAX_CHARS ? text.slice(-TOOL_OUTPUT_MAX_CHARS) : text
}

/** The exit code the bash result marker carries, or null. */
function exitCodeOf(text: string): number | null {
  const match = EXIT_CODE_MARKER.exec(text)
  return match === null ? null : Number(match[1])
}

/** Repository-relative written paths from a tool result's `meta.diffs`. */
function writtenPathsOf(meta: unknown, repoPath: string): string[] {
  const record = recordOf(meta)
  const diffs = record?.diffs
  if (!Array.isArray(diffs)) return []
  const paths: string[] = []
  for (const diff of diffs) {
    const entry = recordOf(diff)
    const path = entry?.path
    if (typeof path !== 'string' || path === '') continue
    if (!isAbsolute(path)) {
      paths.push(path.split(sep).join('/'))
      continue
    }
    const rel = relative(repoPath, path)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue
    paths.push(rel.split(sep).join('/'))
  }
  return [...new Set(paths)]
}

/** The token-sum bucket fields of the `tokenUsage` projection. */
const TOKEN_BUCKETS = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const

/** Sum the four provider token buckets, or null when no projection exists. */
function totalTokensOf(values: Readonly<Record<string, unknown>> | undefined): number | null {
  const usage = recordOf(values?.tokenUsage)
  if (usage === null) return null
  let total = 0
  let seen = false
  for (const key of TOKEN_BUCKETS) {
    const count = numberOf(usage[key])
    if (count === null) continue
    seen = true
    total += Math.max(0, count)
  }
  return seen ? total : null
}

/** Context occupancy and window from the `contextPressure` projection. */
function contextOf(values: Readonly<Record<string, unknown>> | undefined): { tokens: number | null; window: number | null } {
  const pressure = recordOf(values?.contextPressure)
  if (pressure === null) return { tokens: null, window: null }
  return {
    tokens: numberOf(pressure.projectedTokens) ?? numberOf(pressure.pressureTokens),
    window: numberOf(pressure.contextWindow),
  }
}

/** One tool call folded from a `tool/call` event. */
function callEventOf(event: HostSessionEvent): TrackedCall | null {
  const data = recordOf(event.data)
  if (data === null) return null
  if (typeof data.callId !== 'string' || typeof data.name !== 'string') return null
  return {
    callId: data.callId,
    at: isoOf(event.time),
    tool: data.name,
    command: commandOf(data.name, data.arguments),
    exitCode: null,
    writtenPaths: [],
    output: '',
  }
}

/** Apply one `tool/call` or `tool/result` event to a session's tracked calls. */
function foldToolEvent(
  calls: TrackedCall[],
  event: HostSessionEvent,
  repoPath: string,
): TrackedCall[] {
  if (event.type === 'tool/call') {
    const call = callEventOf(event)
    if (call === null) return calls
    const next = [...calls.filter((entry) => entry.callId !== call.callId), call]
    return next.slice(-TOOL_CALL_WINDOW)
  }
  if (event.type !== 'tool/result') return calls
  const data = recordOf(event.data)
  const message = recordOf(data?.message)
  const callId = message?.toolCallId
  if (typeof callId !== 'string') return calls
  const index = calls.findIndex((entry) => entry.callId === callId)
  if (index < 0) return calls
  const current = calls[index] as TrackedCall
  const output = resultTextOf(message)
  const updated: TrackedCall = {
    ...current,
    exitCode: exitCodeOf(output),
    writtenPaths: writtenPathsOf(data?.meta, repoPath),
    output,
  }
  const next = [...calls]
  next[index] = updated
  return next
}

/** The item id an inbox splice inserted for one host message id, if any. */
function splicedItemId(event: HostSessionEvent, hostMessageId: string): string | null {
  const inserted = recordOf(event.data)?.inserted
  if (!Array.isArray(inserted)) return null
  let found: string | null = null
  for (const message of inserted) {
    const entry = recordOf(message)
    const source = recordOf(entry?.source)
    if (typeof entry?.id === 'string' && source?.rpcId === hostMessageId) found = entry.id
  }
  return found
}

/** The message id a `user/message` event consumed, if any. */
function consumedMessageId(event: HostSessionEvent): string | null {
  const entry = recordOf(event.data)
  return typeof entry?.id === 'string' ? entry.id : null
}

/**
 * The pending queue item id matching one host message id, or null when the
 * message was consumed or never queued. Reads the durable splice/user events
 * because the installed session list exposes no queue.
 */
function queuedItemId(events: readonly HostSessionEvent[], hostMessageId: string): string | null {
  let itemId: string | null = null
  const consumed = new Set<string>()
  for (const event of events) {
    if (event.type === 'agent/inbox/spliced') {
      const found = splicedItemId(event, hostMessageId)
      if (found !== null) itemId = found
    } else if (event.type === 'user/message') {
      const consumedId = consumedMessageId(event)
      if (consumedId !== null) consumed.add(consumedId)
    }
  }
  return itemId !== null && !consumed.has(itemId) ? itemId : null
}

/** One public SessionToolCall row. */
function publicCall(call: TrackedCall): SessionToolCall {
  return {
    at: call.at,
    tool: call.tool,
    command: call.command,
    exitCode: call.exitCode,
    writtenPaths: call.writtenPaths,
    output: call.output,
  }
}

/** Approval fields from one `approval/asked` event. */
function approvalAskedOf(
  event: HostSessionEvent,
  calls: readonly TrackedCall[],
): { requestId: string; tool?: string; command: string | null } | null {
  const data = recordOf(event.data)
  if (data === null || typeof data.id !== 'string') return null
  const tool = typeof data.toolName === 'string' ? data.toolName : undefined
  const callId = typeof data.callId === 'string' ? data.callId : null
  const command = callId === null
    ? null
    : calls.find((entry) => entry.callId === callId)?.command ?? null
  return { requestId: data.id, ...(tool === undefined ? {} : { tool }), command }
}

/**
 * Build the plan SessionHost over real host services and attach its event fold.
 */
export function createPlanSessionHost(deps: PlanSessionHostDeps): PlanSessionHost {
  const runGit = deps.runGit ?? nodeGitRunner
  const newRequestId = deps.createRequestId ?? randomUUID
  const log = deps.log ?? (() => {})
  const tracks = new Map<string, SessionTrack>()
  let approvals: ApprovalTrackerState = EMPTY_APPROVALS
  let detach: (() => void) | null = null

  const trackFor = (sessionId: string): SessionTrack => {
    let track = tracks.get(sessionId)
    if (track === undefined) {
      track = { calls: [], lastEventAt: null, seeded: false }
      tracks.set(sessionId, track)
    }
    return track
  }

  const foldEvent = (sessionId: string, event: HostSessionEvent): void => {
    const track = trackFor(sessionId)
    track.calls.splice(0, track.calls.length, ...foldToolEvent(track.calls, event, deps.repoPath))
    if (event.time !== undefined) track.lastEventAt = isoOf(event.time)
    if (event.type === 'approval/asked') {
      const asked = approvalAskedOf(event, track.calls)
      if (asked === null) return
      approvals = foldApprovalSignal(approvals, {
        kind: 'asked',
        sessionId,
        requestId: asked.requestId,
        at: track.lastEventAt ?? isoOf(event.time),
        ...(asked.tool === undefined ? {} : { tool: asked.tool }),
        command: asked.command,
      })
    } else if (event.type === 'approval/decided') {
      const data = recordOf(event.data)
      if (data === null || typeof data.id !== 'string') return
      approvals = foldApprovalSignal(approvals, {
        kind: 'decided',
        sessionId,
        requestId: data.id,
        at: track.lastEventAt ?? isoOf(event.time),
      })
    }
  }

  const makePrompt = async (
    sessionId: string,
    text: string,
    mode: DeliveryMode,
  ): Promise<string> => {
    const requestId = newRequestId()
    // The installed host controller requires a caller signal and aborts prompt
    // admission through it; this adapter has no cancellation of its own, so it
    // hands over a fresh signal that is never aborted.
    const result = await deps.sessionController.prompt({
      requestId,
      sessionId,
      mode,
      content: [{ type: 'text', text }],
    }, new AbortController().signal)
    if (result?.accepted !== true) throw new Error(`the host did not accept a prompt for session ${sessionId}`)
    return requestId
  }

  const host: PlanSessionHost = {
    attach() {
      if (detach !== null) return detach
      const off = deps.onSessionEvent((session, event) => {
        try {
          foldEvent(session.id, event)
        } catch (error) {
          log(`plan session event fold failed for ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      })
      const dispose = (): void => {
        if (detach === null) return
        detach = null
        off()
      }
      detach = dispose
      return dispose
    },

    async listSessions(): Promise<readonly ObservedSession[]> {
      const listed = await deps.sessionController.list({})
      const rows: readonly HostSessionRow[] = Array.isArray(listed)
        ? listed
        : (listed as { readonly items?: readonly HostSessionRow[] }).items ?? []
      const archivedIds = new Set(deps.workspaceRegistry.archivedSessionIds ?? [])
      return rows.map((row): ObservedSession => {
        const track = tracks.get(row.sessionId)
        const values = row.projections?.values
        const context = contextOf(values)
        const approval = pendingApproval(approvals, row.sessionId)
        return {
          sessionId: row.sessionId,
          running: row.running === true,
          archived: archivedIds.has(row.sessionId),
          lastEventAt: track?.lastEventAt ?? null,
          contextTokens: context.tokens,
          contextWindow: context.window,
          totalTokens: totalTokensOf(values),
          queuedMessageIds: [],
          pendingApprovalSince: pendingApprovalSince(approvals, row.sessionId),
          pendingApproval: approval,
        }
      })
    },

    async createTopicSession(input: {
      readonly topicId: TopicId
      readonly title: string
      readonly seed: string
    }): Promise<SessionId> {
      const target = topicIsolationTarget(input.topicId)
      const created = await createCheckout({ runGit }, { repoPath: deps.repoPath, target })
      if (!created.ok) {
        if (created.code !== CHECKOUT_ERROR.alreadyExists) {
          throw new Error(`cannot create the topic clone for ${input.topicId}: ${created.message}`)
        }
      }
      const clone = topicBranch(deps.repoPath, input.topicId)
      const existing = await deps.workspaceRegistry.resolveByPath(clone.path)
      const workspaceId = existing?.id ?? (await deps.workspaceRegistry.create(clone.path, input.title)).id
      const session = await deps.sessionController.create({
        workspaceId,
        agentPreset: TOPIC_PRESET,
      })
      if (session.agentPreset !== TOPIC_PRESET) {
        throw new Error(
          `topic session ${session.sessionId} did not mount preset ${TOPIC_PRESET}; got ${String(session.agentPreset)}`,
        )
      }
      await deps.sessionController.rename({ sessionId: session.sessionId, title: input.title })
      if (input.seed.trim() !== '') await makePrompt(session.sessionId, input.seed, 'queue')
      return session.sessionId
    },

    prompt(input): Promise<string> {
      return makePrompt(input.sessionId, input.text, input.mode)
    },

    async retract(input): Promise<boolean> {
      const controller = deps.sessionController
      const query = deps.sessionQuery
      if (typeof controller.updateQueue !== 'function' || query === undefined) return false
      let loaded: { readonly events?: readonly HostSessionEvent[] }
      try {
        loaded = await query.load(input.sessionId)
      } catch (error) {
        log(`retract could not read session ${input.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
        return false
      }
      const itemId = queuedItemId(loaded.events ?? [], input.hostMessageId)
      if (itemId === null) return false
      try {
        await controller.updateQueue({ sessionId: input.sessionId, itemId, action: { kind: 'remove' } })
        return true
      } catch {
        return false
      }
    },

    async injectIntoMaster(text: string): Promise<void> {
      const master = deps.masterSessionId()
      if (master === null) return
      const agent = deps.agents?.get?.(master)
      if (typeof agent?.inject !== 'function') return
      agent.inject({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      })
    },

    async wakeMaster(text: string): Promise<void> {
      const master = deps.masterSessionId()
      if (master === null) throw new Error('no master session is bound; cannot wake it')
      await makePrompt(master, text, 'queue')
    },

    async archiveSession(sessionId: SessionId): Promise<void> {
      await deps.workspaceRegistry.archiveSession(sessionId)
    },

    async recentToolCalls(sessionId: SessionId, limit: number): Promise<readonly SessionToolCall[]> {
      const track = trackFor(sessionId)
      if (!track.seeded) {
        track.seeded = true
        if (deps.sessionQuery !== undefined) {
          try {
            const loaded = await deps.sessionQuery.load(sessionId)
            for (const event of loaded.events ?? []) {
              track.calls.splice(0, track.calls.length, ...foldToolEvent(track.calls, event, deps.repoPath))
            }
          } catch (error) {
            log(`recentToolCalls could not seed session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
      const bounded = Math.max(0, Math.floor(limit))
      const start = bounded === 0 ? track.calls.length : Math.max(0, track.calls.length - bounded)
      return track.calls.slice(start).map(publicCall)
    },
  }

  return host
}
