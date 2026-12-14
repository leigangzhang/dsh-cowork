/**
 * `cowork_document` (V0.7 L8): the topic's suggestions and annotation replies
 * on a document it owns.
 *
 * The protocol params and result come from `src/protocol/tools.ts`; the
 * document domain owns permissions, anchors, and suggestion rules.
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { CoworkDocumentParams } from '../protocol/index.js'
import type { PlanToolRuntime } from '../platform/plan-tools.js'
import { runTopicTool } from '../platform/plan-tools.js'
import { renderJson } from '../platform/tool-runtime.js'

/** Register `cowork_document`. */
export function registerDocumentTools(ctx: unknown, runtime: PlanToolRuntime): Array<() => void> {
  const host = ctx as { tools: { register(definition: ToolDefinition): () => void } }
  return [host.tools.register(defineTool({
    name: 'cowork_document',
    description:
      'Suggest document edits, reply to one annotation, or propose element changes on a canvas document this topic owns. Suggestions never overwrite the user document; they wait for the user to accept or reject them. Topic only.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['suggest', 'reply', 'suggest_elements'],
        description: 'Document command.',
      },
      documentId: { type: 'string', description: 'Target document id.' },
      suggestions: { type: 'array', items: { type: 'json' }, description: 'SuggestionDraft entries for action suggest.' },
      threadId: { type: 'string', description: 'Annotation thread id for reply or an optional link.' },
      body: { type: 'string', description: 'Reply body for action reply.' },
      changes: { type: 'array', items: { type: 'json' }, description: 'ElementChange entries for action suggest_elements.' },
      rationale: { type: 'string', description: 'One-line rationale for suggest_elements.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    execute: (args, exec) => runTopicTool('cowork_document', exec, runtime, async (caller) => {
      const input = args as Record<string, unknown>
      const action = input.action as CoworkDocumentParams['action']
      const params = action === 'suggest'
        ? {
            action: 'suggest' as const,
            documentId: input.documentId as string,
            suggestions: input.suggestions as Extract<CoworkDocumentParams, { action: 'suggest' }>['suggestions'],
          }
        : action === 'reply'
          ? {
              action: 'reply' as const,
              threadId: input.threadId as string,
              body: input.body as string,
            }
          : {
              action: 'suggest_elements' as const,
              documentId: input.documentId as string,
              changes: input.changes as Extract<CoworkDocumentParams, { action: 'suggest_elements' }>['changes'],
              rationale: input.rationale as string,
              threadId: (input.threadId ?? null) as string | null,
            }
      return runtime.document(caller, params)
    }),
  }))]
}
