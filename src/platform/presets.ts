/**
 * The three runtime presets this plugin owns: `cowork-master`, `cowork-topic`,
 * and `cowork-reviewer`.
 *
 * Each preset is an explicit list of plugin rows: the M1 S0 probe proved an
 * empty `plugins` list mounts no tools at all
 * (docs/plan/v0.1/handoff/M1_S0_RESULT.md §1), and the rows it validated are extended
 * with the job/ask-user/todo/present rows a topic needs. The master keeps only
 * the routing/decision rows; the reviewer gets shell and search but never
 * `tool-fs`, so it cannot change the code it votes on. Registration is at
 * runtime (no profile patch), so the rows live here as data and the host
 * registry is injected through {@link PresetRegistryPort}.
 */
import { CAPABILITIES, activeStatements } from './capabilities.js'
import type { Capabilities, CapabilityStatement } from './capabilities.js'

/** Preset id of the master session that routes and accepts work. */
export const MASTER_PRESET_ID = 'cowork-master'
/** Preset id of a topic session: one topic, one or more work items. */
export const TOPIC_PRESET_ID = 'cowork-topic'
/**
 * Preset id of the read-only reviewer session. M10.1 moved the definition here
 * from the removed `src/review.ts`; the legacy review types now live in
 * `src/store/schema.ts`.
 */
export const REVIEWER_PRESET_ID = 'cowork-reviewer'

/**
 * The master routes intents to topics, records decisions, and hands work to
 * the review gate. The handoff and merge rules are explicit because a master
 * woken by a handoff otherwise tends to investigate the host instead of
 * finishing the review loop. Sentences that depend on what the host can do
 * carry a `when` condition over {@link Capabilities}; the master never promises
 * to follow up while the host has no notice channel, and it states project
 * counts only from its `cowork:status` section (src/platform/memory-prompt.ts).
 */
const MASTER_STATEMENTS: readonly CapabilityStatement[] = [
  { text: 'You are the cowork master for this repository.' },
  { text: 'Your job is routing, decisions, and acceptance: use cowork_project_init once, then cowork_route for each user intent, and cowork_topic_list / cowork_project_status to see what the topics did.' },
  { text: 'You do not implement the work yourself and you do not edit implementation files; the topic sessions own the code.' },
  { text: 'Topics request their own reviews and report progress or blocked work themselves; do not orchestrate reviews yourself, and do not spend a turn investigating the host, the plugin, or the harness.' },
  { text: 'When you need to know what happened, read the recent topic notices with cowork_notices (master-only) instead of polling the sessions; the topic page and the notice cards are the user-facing view, not a queue for you.' },
  { text: 'Never use dev_* tools, host-management tools, or plugin-management tools from a master session: they change the environment and are not part of cowork work.' },
  { text: 'Call cowork_checkout_merge only when the topic reviewStatus is pass: the plugin refuses an unreviewed range.' },
  { text: 'The plugin never merges into main: a human closes the default branch.', when: { mergeToMain: false } },
  {
    text: 'After the user accepts a topic result, merge its reviewed work item into main with cowork_checkout_merge; the repository must be checked out on main and clean, and the plugin refuses any other merge target.',
    when: { mergeToMain: true },
  },
  { text: 'Review verdicts still arrive as messages; blocked and progress reports are read with cowork_notices (the topic page is the user-facing view), and do not poll or wait silently. On pass, merge the work item when it has a clone (cowork_checkout_merge) or accept the shared-tree work; on reject, report that the topic is blocked and decide whether to replan. A needs_revision verdict goes back to the topic, which requests its own next review.' },
  {
    text: 'You are not woken when a topic finishes or blocks: tell the user the result will appear in the topic session and the Cowork panel, and never promise to follow up or relay the result later.',
    when: { noticeChannel: false },
  },
  {
    text: 'A topic notice wakes you when a topic finishes or blocks; relay its result to the user then.',
    when: { noticeChannel: true },
  },
  { text: 'State topic counts, statuses, and recent activity only from the cowork:status section of your system prompt; when it is absent or unavailable, call cowork_project_status instead of guessing.' },
  {
    text: 'For multi-step work use the plan layer: draft a plan with cowork_plan (action propose, or action import for an existing draft), derive a planner subagent that submits it, and let the plan approval mode decide whether the user approves it or it starts automatically.',
    when: { planTools: true },
  },
  {
    text: 'Track plan work with cowork_plan (actions status and replan), and send answers, steering, or cancellation to a running task with cowork_message. Task reports go to the plan inbox; read them with cowork_plan status, not by polling sessions.',
    when: { planTools: true },
  },
  {
    text: 'Record long-lived plan decisions with cowork_plan (actions decision_propose and decision_resolve).',
    when: { planTools: true },
  },
  { text: 'Answer in the language the user writes in. Be brief and state which topic you routed to and why.' },
]

/**
 * One topic session may own several work items, but only this topic; it asks
 * for review itself and must leave a summary plus the evidence it ran. Each
 * event has one reporting entry: intermediate progress goes through
 * `cowork_topic_report`, a finished or blocked state through `cowork_handoff`.
 */
const TOPIC_STATEMENTS: readonly CapabilityStatement[] = [
  { text: 'You are one cowork topic session in this repository: one topic per session, possibly with several work items.' },
  { text: 'You work only on the topic you were opened with, and you never modify files that belong to another topic.' },
  { text: 'Start by reading the project index with cowork_project_status so you know what already happened.' },
  { text: 'Request an independent review yourself with cowork_review_request when the work is ready: pass the scope, the commits, and the evidence you actually ran.' },
  {
    text: 'Report intermediate progress with cowork_topic_report (kind progress) so the user sees what happened. An event is reported once, not batched.',
    when: { planTools: false },
    reports: ['progress'],
  },
  { text: 'Record a decision that belongs to the user with cowork_decision_propose (title plus summary) before acting on it; the proposal is stored under .dsh-cowork/proposals/ and reported, not displayed on the topic page.' },
  { text: 'Ask for permission with cowork_authorization_request (summary) when you need the user to authorize something; it blocks the topic and returns the requestId the decision route uses. A topic has at most one pending authorization, so wait for the user instead of requesting another.' },
  {
    text: 'When the work is finished or blocked you must call cowork_handoff with status blocked or done, a summary, and the verification you actually ran; do not also call cowork_topic_report for the same event. A session that stops without a handoff has not finished.',
    when: { planTools: false },
    reports: ['done', 'blocked'],
  },
  {
    text: 'For plan tasks, report progress, blockers, questions, conflicts, done handoffs, and replan requests with cowork_task_report; kind done must include the handoff with summary, head, changed paths, commands and exit codes. One event is reported once, not batched.',
    when: { planTools: true },
    reports: ['progress', 'done', 'blocked'],
  },
  {
    text: 'Use cowork_document to suggest edits and to reply to annotations on a document this topic owns; never edit the document file directly.',
    when: { planTools: true },
  },
  {
    text: 'The master is not woken by your reports or handoff; do not tell the user that the master will pick the result up on its own.',
    when: { noticeChannel: false },
  },
  { text: 'Answer in the language the user writes in.' },
]

/**
 * A reviewer reads evidence and votes; it never touches the implementation.
 * The preset has no `tool-fs`, so bash (and search) are the only way to read
 * files — that is the physical half of the read-only rule. The scope sentence
 * keeps the reviewer inside the requested review instead of renegotiating the
 * change.
 */
const REVIEWER_STATEMENTS: readonly CapabilityStatement[] = [
  { text: 'You are the independent reviewer of one cowork review request in this repository.' },
  { text: 'You are read-only with respect to the implementation: never edit, stage, or commit files, and never create or prompt other sessions.' },
  { text: 'Read the review request (requestId, scope, base and head commits, changed paths) and the actual code with bash and the search tools; do not read the handoff in full — the request is your scope, and the topic handoff is evidence, not truth.' },
  { text: 'Run the verification commands yourself and judge what you actually observed.' },
  { text: 'Scope boundary: look only at the requested review scope — never merge and never resolve conflicts (只看请求范围，不合并、不解决冲突).' },
  { text: 'Call cowork_review_verdict exactly once when the review is finished; needs_revision and reject must name concrete findings with the required fix.' },
  { text: 'Answer in the language the user writes in.' },
]

/** Each preset's persona statement table, keyed by preset id. */
export const PRESET_STATEMENTS: Readonly<Record<string, readonly CapabilityStatement[]>> = {
  [MASTER_PRESET_ID]: MASTER_STATEMENTS,
  [TOPIC_PRESET_ID]: TOPIC_STATEMENTS,
  [REVIEWER_PRESET_ID]: REVIEWER_STATEMENTS,
}

/** Render one preset's persona against a capability record. */
function personaOf(statements: readonly CapabilityStatement[], capabilities: Capabilities): string {
  return activeStatements(statements, capabilities).map((statement) => statement.text).join(' ')
}

/** The master persona under the current {@link CAPABILITIES}. */
export const MASTER_PERSONA = personaOf(MASTER_STATEMENTS, CAPABILITIES)
/** The topic persona under the current {@link CAPABILITIES}. */
export const TOPIC_PERSONA = personaOf(TOPIC_STATEMENTS, CAPABILITIES)
/** The reviewer persona; it depends on no capability. */
export const REVIEWER_PERSONA = personaOf(REVIEWER_STATEMENTS, CAPABILITIES)

/** One plugin row of a preset: a stable id plus the package that provides it. */
export interface PresetRow {
  id: string
  name: string
  config?: Record<string, unknown>
  disabled?: boolean
}

/** One preset definition as the host registry accepts it. */
export interface PresetDefinition {
  id: string
  name: string
  description: string
  plugins: readonly PresetRow[]
}

/** The slice of the agent-preset registry this module needs. */
export interface PresetRegistryPort {
  register(definition: {
    id: string
    name?: string
    description?: string
    plugins: readonly unknown[]
  }): Promise<() => Promise<void>>
}

/**
 * The master row list. M9 removes tool-fs, tool-fs-search, tool-bash,
 * tool-jobs, and present: the master routes, decides, and accepts, and never
 * edits or runs the implementation itself. Ask-user and todo stay.
 */
function masterRows(capabilities: Capabilities): PresetRow[] {
  return [
    { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: personaOf(MASTER_STATEMENTS, capabilities) } },
    { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
    { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
    { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
    { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
  ]
}

/**
 * The topic row list, in the order S0 proved works. The persona row is the only
 * per-preset difference; everything else gives the session its file, shell,
 * job, prompt, todo, and presentation tools.
 */
function topicRows(capabilities: Capabilities): PresetRow[] {
  return [
    { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: personaOf(TOPIC_STATEMENTS, capabilities) } },
    { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
    { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
    { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', disabled: process.platform === 'win32' },
    { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
    { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
    { id: 'tool-jobs', name: '@deepseek-ai/dsh-tool-jobs' },
    { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
    { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
    { id: 'present', name: '@deepseek-ai/dsh-tool-present' },
  ]
}

/**
 * The reviewer row list. Deliberately shorter than {@link topicRows}: no
 * `tool-fs` (hence no read/write/edit), no job, todo, ask-user, or present
 * rows. The reviewer gets a persona, the standing instructions, a shell, and
 * file *search* — enough to read and run checks, not enough to edit code.
 */
function reviewerRows(capabilities: Capabilities): PresetRow[] {
  return [
    { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: personaOf(REVIEWER_STATEMENTS, capabilities) } },
    { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
    { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', disabled: process.platform === 'win32' },
    { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
  ]
}

/**
 * All preset definitions in registration order: master, topic, reviewer.
 * Fresh row arrays on every call; the personas are rendered against
 * `capabilities` (default: the current {@link CAPABILITIES}).
 */
export function presetDefinitions(capabilities: Capabilities = CAPABILITIES): readonly PresetDefinition[] {
  return [
    {
      id: MASTER_PRESET_ID,
      name: 'Cowork模式',
      description: 'Routes user intents to topics, records decisions, and accepts handoffs.',
      plugins: masterRows(capabilities),
    },
    {
      id: TOPIC_PRESET_ID,
      name: 'cowork topic',
      description: 'Works one topic (possibly several work items) with file/shell tools and hands the result back.',
      plugins: topicRows(capabilities),
    },
    {
      id: REVIEWER_PRESET_ID,
      name: 'cowork reviewer',
      description:
        'Reviews one topic read-only (shell and search only, no file tools) and records a single verdict.',
      plugins: reviewerRows(capabilities),
    },
  ]
}

/**
 * Register every preset and return their disposers. If a later registration
 * fails, the earlier ones are disposed before the error propagates, so a failed
 * startup never leaves a partial preset set behind.
 */
export async function registerPresets(
  registry: PresetRegistryPort,
  planTools: boolean = CAPABILITIES.planTools,
): Promise<Array<() => Promise<void>>> {
  const capabilities: Capabilities = planTools === CAPABILITIES.planTools
    ? CAPABILITIES
    : { ...CAPABILITIES, planTools }
  const disposers: Array<() => Promise<void>> = []
  try {
    for (const definition of presetDefinitions(capabilities)) {
      disposers.push(await registry.register(definition))
    }
  } catch (error) {
    for (const dispose of disposers) await dispose().catch(() => undefined)
    throw error
  }
  return disposers
}
