/**
 * Pure context-cap rules: the runtime-context line, the level it reports, the
 * tool actions it protects, and the denial text.
 *
 * The module owns no host, filesystem, or clock access. The caller supplies the
 * usage sample, the stage id, the limits, and one pending tool call, which keeps
 * the rules deterministic and unit-testable without a running DSH host.
 *
 * The rendered strings are a model-facing contract, not diagnostics: the line
 * always carries the session id, the stage, the used context, and both limits,
 * and past the handoff line it tells the model what will be refused. The
 * numbers come from the plugin configuration; this module never defaults them.
 */

/** Tokens after which a session hands over, and tokens at which protected actions stop. */
export interface ContextLimits {
  /** Write the handoff and continue in a fresh session at or after this sample. */
  readonly handoffTokens: number
  /** Refuse `git push`, `gh pr create`, and review dispatch at or after this sample. */
  readonly stopTokens: number
}

/**
 * Marker the dispatcher puts in a stage session's title.
 *
 * The larger cap belongs to dispatcher-mode execution sessions, not to the
 * dispatcher itself: the dispatcher renames every stage session it creates so
 * the title carries `【执行】` next to the stage id. Every other session — the
 * dispatcher, an AgentTeam captain or member, a single session — keeps the
 * default caps, and a missing title is never widened.
 */
const DISPATCHER_EXECUTION_MARKER = '【执行】'

/** Position of one usage sample against the two limits. */
export type ContextLevel = 'normal' | 'handoff' | 'stop'

/** The three actions refused at the stop line. */
export type ProtectedAction = 'push' | 'pull-request' | 'review'

/** Input for the one-line runtime-context snapshot. */
export interface RuntimeContextInput {
  readonly sessionId: string
  /** Stage id read from the session title; absent when the title carries none. */
  readonly stageId: string | undefined
  /** Provider-reported context pressure; absent until the host reports usage. */
  readonly usedTokens: number | undefined
  readonly limits: ContextLimits
}

/** The usage sample and limits one denial reports. */
export interface ContextCapDenialInput {
  readonly usedTokens: number
  readonly limits: ContextLimits
}

/** The host's shell tool: the only place a git or gh command travels today. */
export const BASH_TOOL_NAME = 'bash'

/** The plugin tool that opens an independent reviewer session. */
export const REVIEW_DISPATCH_TOOL_NAME = 'cowork_review_request'

/** A stage id embedded in a session title, such as `K5`, `S2`, or `C1`. */
const STAGE_ID = /(?:^|[^A-Za-z0-9])([A-Z]{1,2}\d{1,2})(?![0-9A-Za-z]|\.\d)/u

/** One shell segment boundary; a `git push` before it is a different command. */
const SEGMENT_BREAK = /[;&|\n]+/u

/**
 * `git` with zero or more global options, then `push` as the subcommand.
 *
 * Matching `push` anywhere after `git` refused a checkout or merge of a branch
 * literally named `push`; anchoring it after the option list keeps a branch name
 * out of the protected-action set. `-C dir`, `-c key=value`, attached `-cfoo`
 * forms, and long options are the supported global shapes; the value-taking
 * long options accept both `--opt value` and `--opt=value`.
 */
const GIT_PUSH = /\bgit\b(?:\s+(?:-[Cc]\s+\S+|-[A-Za-z][^\s]*|--(?:git-dir|work-tree|namespace|exec-path|super-prefix|attr-source|config-env)(?:\s+\S+|=\S+)?|--[A-Za-z0-9-]+(?:=\S+)?))*\s+push(?:\s|$)/u

/** `gh pr create` in one shell segment, quoting already removed. */
const GH_PR_CREATE = /\bgh\b[^;&|\n]*\s+pr\s+create(?:\s|$)/u

/** Longest session id the line echoes, in characters. */
const SESSION_ID_MAX_CHARS = 120

/** Quoted and backticked spans, replaced with a neutral token before matching. */
const QUOTED_DATA = /'[^']*'|"[^"]*"|`[^`]*`/gu

/** A shell comment: `#` at a word start, to the end of its line. */
const SHELL_COMMENT = /(?:^|\s)#[^\n]*/u

/** Model-facing label of each protected action in the denial text. */
const ACTION_LABELS: Readonly<Record<ProtectedAction, string>> = Object.freeze({
  push: 'git push',
  'pull-request': 'gh pr create',
  review: '派评审（cowork_review_request）',
})

/** Insert thousands separators without depending on the process locale. */
export function formatTokens(tokens: number): string {
  return String(tokens).replace(/\B(?=(\d{3})+(?!\d))/gu, ',')
}

/**
 * Collapse one untrusted value into a bounded single line.
 *
 * The line is a field list, so a newline or control character in a session id
 * would forge the next field. Runs of spaces collapse, and the value is cut
 * without splitting a surrogate pair.
 */
function oneLine(value: string, max: number): string {
  const flat = value
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ')
    .replace(/ {2,}/gu, ' ')
    .trim()
  if (flat.length <= max) return flat
  let bounded = ''
  for (const point of flat) {
    if (bounded.length + point.length > max) break
    bounded += point
  }
  return bounded
}

/**
 * Extract the stage id from one session title.
 *
 * The dispatch convention is that a stage session's title starts with (or
 * contains) its stage id, so the first `K5`-shaped token is the stage. A shape
 * that is part of a version (`V0.5`) is not a stage id. No match stays
 * explicit: the line reports "未设置" instead of inventing one.
 */
export function extractStageId(title: string | undefined): string | undefined {
  if (typeof title !== 'string') return undefined
  return STAGE_ID.exec(title)?.[1]
}

/** Where one usage sample sits against the limits; absent usage is `normal`. */
export function contextLevel(usedTokens: number | undefined, limits: ContextLimits): ContextLevel {
  if (usedTokens === undefined) return 'normal'
  if (usedTokens >= limits.stopTokens) return 'stop'
  if (usedTokens >= limits.handoffTokens) return 'handoff'
  return 'normal'
}

/** Whether one session title marks a dispatcher-mode execution session. */
export function isDispatcherExecutionTitle(title: string | undefined): boolean {
  return typeof title === 'string' && title.includes(DISPATCHER_EXECUTION_MARKER)
}

/**
 * Pick the cap pair one session runs against.
 *
 * Only a session whose title carries {@link DISPATCHER_EXECUTION_MARKER} gets
 * the larger pair; the dispatcher itself, an AgentTeam session, a single
 * session, and an unmarked stage session keep the default pair. The default is
 * the fallback, so a missing or unexpected title never widens a session.
 */
export function selectContextLimits(
  dispatcherExecution: boolean,
  defaultLimits: ContextLimits,
  dispatcherExecutionLimits: ContextLimits,
): ContextLimits {
  return dispatcherExecution ? dispatcherExecutionLimits : defaultLimits
}

/** The four configured cap numbers, structurally mirrored from `context` config. */
export interface ContextCapConfig {
  readonly handoffTokens: number
  readonly stopTokens: number
  readonly executionHandoffTokens: number
  readonly executionStopTokens: number
}

/** The two cap pairs a host runs: the default pair and the `【执行】` pair. */
export interface ContextLimitPairs {
  readonly defaultLimits: ContextLimits
  readonly dispatcherExecutionLimits: ContextLimits
}

/**
 * Build both cap pairs from the plugin configuration.
 *
 * The assembly has a byte budget, and one constructor keeps the two pairs from
 * drifting apart when a config key moves.
 */
export function contextLimitsFor(config: ContextCapConfig): ContextLimitPairs {
  return {
    defaultLimits: { handoffTokens: config.handoffTokens, stopTokens: config.stopTokens },
    dispatcherExecutionLimits: {
      handoffTokens: config.executionHandoffTokens,
      stopTokens: config.executionStopTokens,
    },
  }
}

/**
 * Remove quoted spans so a word inside data is not mistaken for a command.
 *
 * The span becomes one neutral token rather than nothing, so an option argument
 * such as `git -C "repo path" push` still has its argument and the subcommand
 * stays in the anchored position.
 */
function withoutQuotedData(command: string): string {
  return command.replace(QUOTED_DATA, ' quoted-data ')
}

/** Strip shell comments before splitting, so `# … ; git push` stays one command. */
function withoutComments(command: string): string {
  return command.split('\n').map((line) => line.replace(SHELL_COMMENT, ' ')).join('\n')
}

/** The protected action one pending tool call would perform, or `null`. */
export function protectedActionOf(toolName: string, args: unknown): ProtectedAction | null {
  if (toolName === REVIEW_DISPATCH_TOOL_NAME) return 'review'
  if (toolName !== BASH_TOOL_NAME) return null
  const record = args !== null && typeof args === 'object' ? (args as Record<string, unknown>) : {}
  const command = record.command
  if (typeof command !== 'string') return null
  const bare = withoutComments(withoutQuotedData(command))
  for (const segment of bare.split(SEGMENT_BREAK)) {
    if (GIT_PUSH.test(segment)) return 'push'
    if (GH_PR_CREATE.test(segment)) return 'pull-request'
  }
  return null
}

/**
 * Render the one-line runtime-context snapshot.
 *
 * The line is injected every step and is the only place a session learns its
 * own id, stage, and pressure. Past the handoff line it names the handoff as
 * the next action; past the stop line it names the three refused actions.
 */
export function runtimeContextLine(input: RuntimeContextInput): string {
  const sessionId = oneLine(input.sessionId, SESSION_ID_MAX_CHARS) || 'unknown'
  const stage = input.stageId === undefined ? '未设置（会话标题里没有阶段 id）' : oneLine(input.stageId, 16)
  const used = input.usedTokens === undefined ? '未知（宿主未上报）' : `${formatTokens(input.usedTokens)} tokens`
  const head = `【cowork:runtime-context】会话 ${sessionId} · 阶段 ${stage} · 已用上下文 ${used} · 交接线 ${formatTokens(input.limits.handoffTokens)} · 停止线 ${formatTokens(input.limits.stopTokens)}。`
  switch (contextLevel(input.usedTokens, input.limits)) {
    case 'normal':
      return `${head}未到交接线。`
    case 'handoff':
      return `${head}已过交接线：先写交接（已完成/未完成、证据、HEAD、命令与 open findings），换新会话继续；到停止线后 git push、gh pr create 与派评审会被拒绝。`
    case 'stop':
      return `${head}已过停止线：git push、gh pr create 与派评审会被拒绝；先写交接，换新会话。`
  }
}

/**
 * Render the denial for one protected action at the stop line.
 *
 * The text names the sample, the limit, the refused action, and the one action
 * that unblocks the work: write the handoff and retry in a fresh session. It
 * never suggests retrying the same call in this session.
 */
export function contextCapDenial(action: ProtectedAction, input: ContextCapDenialInput): string {
  return `【cowork:context-cap】已到停止线 ${formatTokens(input.limits.stopTokens)}（当前 ${formatTokens(input.usedTokens)} tokens），${ACTION_LABELS[action]} 被拒绝。先写交接（已完成/未完成、证据、HEAD、命令与 open findings），换新会话后重试；本会话不会放行该动作。`
}
