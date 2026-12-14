/**
 * The capability list: what the host and this plugin can actually do, as one
 * read-only record (R12, `INV-COMM-1`).
 *
 * This module is the one home of those facts. The preset personas
 * (`src/platform/presets.ts`) and capability-dependent tool descriptions are
 * {@link CapabilityStatement} tables rendered against the list, so flipping a
 * capability changes every sentence that depends on it. The promise phrases a
 * capability guards live beside the list; `tests/platform/capabilities.test.mjs`
 * renders every prompt under every combination and rejects a phrase that
 * appears while its capability does not hold.
 *
 * The phrase table only constrains the text this plugin writes. The model can
 * still improvise a promise; the master's `cowork:status` section and the
 * statements below give it facts to repeat instead.
 */

/** What the current host and plugin can do. */
export interface Capabilities {
  /**
   * The host can wake a session with a topic notice. False while the plugin
   * wires `NoopTopicNoticePort`: notices stay `pending` and the master is not
   * woken by a topic report or handoff.
   */
  readonly noticeChannel: boolean
  /**
   * The plugin may merge accepted work into `main` under the merge
   * preconditions (checked-out `main`, clean work tree, reviewed head, passed
   * gate); false while it refuses every merge into the default branch.
   */
  readonly mergeToMain: boolean
  /**
   * How a model review starts. `manual`: the topic asks for it with
   * `cowork_review_request`; nothing starts a review on its own. `automatic`
   * is the value a future auto-review would set.
   */
  readonly modelReviewer: 'manual' | 'automatic'
  /**
   * A queued prompt that the session has not taken yet can be withdrawn with
   * `session/updateQueue` `remove`.
   */
  readonly queuedPromptCancel: boolean
  /**
   * The V0.7 plan layer is registered (the `Config.superAgent` switch is on):
   * the five plan tools exist and the plan/report prompt statements apply.
   */
  readonly planTools: boolean
}

/** The capabilities of the host this plugin runs on today. */
export const CAPABILITIES: Capabilities = Object.freeze({
  noticeChannel: false,
  mergeToMain: true,
  modelReviewer: 'manual',
  queuedPromptCancel: true,
  planTools: true,
})

/**
 * One prompt sentence and the capability values it needs. A statement with no
 * `when` always applies. `reports` names the events the sentence requires the
 * session to report, so a guard can prove no event is required twice.
 */
export interface CapabilityStatement {
  readonly text: string
  readonly when?: Partial<Capabilities>
  readonly reports?: readonly string[]
}

/**
 * The statements whose `when` matches `capabilities`, in table order.
 *
 * @param statements The statement table.
 * @param capabilities The capability record to render against.
 * @returns The applicable statements.
 */
export function activeStatements(
  statements: readonly CapabilityStatement[],
  capabilities: Capabilities,
): CapabilityStatement[] {
  return statements.filter((statement) =>
    Object.entries(statement.when ?? {}).every(
      ([key, value]) => capabilities[key as keyof Capabilities] === value,
    ),
  )
}

/** Promise phrases that may appear in plugin-written text only while a capability holds. */
export interface CapabilityPromise {
  readonly capability: keyof Capabilities
  readonly holdsWhen: Capabilities[keyof Capabilities]
  /** Case-insensitive substrings, English and Chinese. */
  readonly phrases: readonly string[]
}

/** The promise phrases each capability guards. */
export const CAPABILITY_PROMISES: readonly CapabilityPromise[] = [
  {
    capability: 'noticeChannel',
    holdsWhen: true,
    phrases: [
      'wakes you',
      'you will be notified',
      'notifies the master',
      'wakes the master',
      'will report back',
      'get back to you',
      'sync back later',
      '会通知你',
      '稍后同步',
      '结果回来后',
      '再同步给你',
    ],
  },
  {
    capability: 'mergeToMain',
    holdsWhen: true,
    phrases: ['merged into main', 'merge it into main', 'merges it into main', '合并到 main', '合入 main'],
  },
  {
    capability: 'modelReviewer',
    holdsWhen: 'automatic',
    phrases: ['review starts automatically', 'automatically reviewed', 'reviewer starts on its own', '自动评审'],
  },
  {
    capability: 'queuedPromptCancel',
    holdsWhen: true,
    phrases: ['withdraw the queued', 'cancel a queued', '撤回排队'],
  },
  {
    capability: 'planTools',
    holdsWhen: true,
    phrases: [
      'cowork_plan',
      'cowork_task_report',
      'cowork_message',
      'cowork_document',
      'planner subagent',
      '派生 planner 子代理',
    ],
  },
]

/**
 * Contexts whose tool results carry a capability-derived `next` sentence
 * (R12 A6): the caller reads what will happen after this call, so the model's
 * answer has a fact to repeat instead of inventing a follow-up promise.
 */
export type NextContext = 'route' | 'report'

const NEXT_STATEMENTS: Readonly<Record<NextContext, readonly CapabilityStatement[]>> = {
  route: [
    {
      text: 'The topic works in its own session; its result will not come back to you automatically. Read cowork_project_status or cowork_notices for its state.',
      when: { noticeChannel: false },
    },
    {
      text: 'The topic works in its own session; a topic notice wakes you when it finishes or blocks.',
      when: { noticeChannel: true },
    },
  ],
  report: [
    {
      text: 'The plugin records this report; the master is not woken by it.',
      when: { noticeChannel: false },
    },
    {
      text: 'The plugin records this report and notifies the master once per event.',
      when: { noticeChannel: true },
    },
  ],
}

/**
 * The `next` sentence one tool result carries, rendered from the capability
 * list so it never promises a channel the host does not have.
 *
 * @param context Which tool result is being described.
 * @param capabilities Capability record (default: the current {@link CAPABILITIES}).
 * @returns The capability-consistent next-step sentence.
 */
export function nextStepText(context: NextContext, capabilities: Capabilities = CAPABILITIES): string {
  return activeStatements(NEXT_STATEMENTS[context], capabilities).map((statement) => statement.text).join(' ')
}
