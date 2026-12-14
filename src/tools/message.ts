/**
 * `cowork_message` (V0.7 L8): the master's down-link answer, steer, or cancel
 * for one plan task's live topic session.
 *
 * The protocol params and result come from `src/protocol/tools.ts`. The plan
 * tool runtime owns task/session lookup, the message envelope, delivery, and
 * queued-message withdrawal.
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  COWORK_MESSAGE_KINDS,
  MESSAGE_PRIORITIES,
  MESSAGE_BODY_MAX_CHARS,
  type CoworkMessageParams,
} from '../protocol/index.js'
import type { PlanToolRuntime } from '../platform/plan-tools.js'
import { runPlanTool } from '../platform/plan-tools.js'
import { renderJson } from '../platform/tool-runtime.js'

/** Register `cowork_message`. */
export function registerMessageTools(ctx: unknown, runtime: PlanToolRuntime): Array<() => void> {
  const host = ctx as { tools: { register(definition: ToolDefinition): () => void } }
  return [host.tools.register(defineTool({
    name: 'cowork_message',
    description:
      'Send an answer, steer, or cancel message to the live session of a plan task. An answer queues for the next turn; steer and cancel jump into the running turn; cancel also withdraws the queued message when one can be withdrawn. Master only.',
    parameters: {
      kind: {
        type: 'string',
        required: true,
        enum: [...COWORK_MESSAGE_KINDS],
        description: 'Message kind: answer, steer, or cancel.',
      },
      taskId: { type: 'string', required: true, description: 'Target task whose live topic session receives the message.' },
      body: { type: 'string', required: true, description: `Message body, at most ${MESSAGE_BODY_MAX_CHARS} characters.` },
      replyTo: { type: 'string', description: 'Message id being answered.' },
      verbatimUserQuote: {
        type: 'boolean',
        description: 'Keep the user quote verbatim under the fixed user-quote marker.',
      },
      priority: { type: 'string', enum: [...MESSAGE_PRIORITIES], description: 'Message priority.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    execute: (args, exec) => runPlanTool(exec, null, async (caller) => {
      const input = args as Record<string, unknown>
      const params: CoworkMessageParams = {
        kind: input.kind as CoworkMessageParams['kind'],
        taskId: input.taskId as string,
        body: input.body as string,
        ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo as string }),
        ...(input.verbatimUserQuote === undefined ? {} : { verbatimUserQuote: input.verbatimUserQuote as boolean }),
        ...(input.priority === undefined ? {} : { priority: input.priority as CoworkMessageParams['priority'] }),
      }
      return runtime.message(caller, params)
    }),
  }))]
}
