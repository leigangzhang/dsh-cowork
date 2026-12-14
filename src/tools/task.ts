/**
 * `cowork_task_report` (V0.7 L8): the topic's unified plan-task report.
 *
 * The protocol params and result come from `src/protocol/tools.ts`; the plan
 * runtime's `taskReport` owns validation, events, state transitions, and the
 * wake decision.
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { TASK_REPORT_KINDS, type CoworkTaskReportParams } from '../protocol/index.js'
import { TaskReportError } from '../domains/plan/errors.js'
import type { PlanToolRuntime } from '../platform/plan-tools.js'
import { PlanToolError, runTopicTool } from '../platform/plan-tools.js'
import { PLAN_TOOL_ERROR_CODES, failure, type ToolFailure } from '../platform/tool-model.js'
import { mapError, renderJson } from '../platform/tool-runtime.js'

const TASK_REPORT_ERROR_CODES: Readonly<Record<string, string>> = Object.freeze({
  body_too_long: PLAN_TOOL_ERROR_CODES.taskBodyTooLong,
  unknown_task: PLAN_TOOL_ERROR_CODES.taskNotFound,
  task_not_active: PLAN_TOOL_ERROR_CODES.taskNotActive,
  not_assigned: PLAN_TOOL_ERROR_CODES.taskNotAssigned,
  missing_handoff: PLAN_TOOL_ERROR_CODES.taskMissingHandoff,
})

function failureOf(error: unknown): ToolFailure {
  if (error instanceof PlanToolError) return failure(error.code, error.message)
  if (error instanceof TaskReportError) {
    return failure(TASK_REPORT_ERROR_CODES[error.code] ?? PLAN_TOOL_ERROR_CODES.taskNotActive, error.message)
  }
  return mapError(error)
}

/** Register `cowork_task_report`. */
export function registerTaskTools(ctx: unknown, runtime: PlanToolRuntime): Array<() => void> {
  const host = ctx as { tools: { register(definition: ToolDefinition): () => void } }
  return [host.tools.register(defineTool({
    name: 'cowork_task_report',
    description:
      'Report plan task progress, a done handoff, a block, question, conflict, or replan request to the plan runtime. kind done requires handoff with head, changed paths, commands and exit codes. Topic only.',
    parameters: {
      kind: {
        type: 'string',
        required: true,
        enum: [...TASK_REPORT_KINDS],
        description: 'Report kind.',
      },
      taskId: { type: 'string', required: true, description: 'Task being reported.' },
      planRev: { type: 'integer', required: true, description: 'Plan revision the topic saw.' },
      body: { type: 'string', required: true, description: 'Report body, at most 2000 characters.' },
      refs: { type: 'array', items: { type: 'json' }, description: 'Artifact refs attached to the report.' },
      handoff: { type: 'json', description: 'TaskHandoff for kind done.' },
      conflictWith: { type: 'json', description: 'Conflicting task ids and paths for kind conflict.' },
      progress: { type: 'number', description: 'Completion 0-1 for kind progress.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    execute: (args, exec) => runTopicTool('cowork_task_report', exec, runtime, async (caller) => {
      const input = args as Record<string, unknown>
      const params: CoworkTaskReportParams = {
        kind: input.kind as CoworkTaskReportParams['kind'],
        taskId: input.taskId as string,
        planRev: input.planRev as number,
        body: input.body as string,
        ...(input.refs === undefined ? {} : { refs: input.refs as CoworkTaskReportParams['refs'] }),
        ...(input.handoff === undefined ? {} : { handoff: input.handoff as CoworkTaskReportParams['handoff'] }),
        ...(input.conflictWith === undefined ? {} : { conflictWith: input.conflictWith as CoworkTaskReportParams['conflictWith'] }),
        ...(input.progress === undefined ? {} : { progress: input.progress as number }),
      }
      return runtime.taskReport(caller, params)
    }, failureOf),
  }))]
}
