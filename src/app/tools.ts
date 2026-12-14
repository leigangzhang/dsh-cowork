/**
 * The cowork tool assembly (M10.4b, V0.7 L8): registration orchestration only.
 *
 * The twenty-nine legacy tools live in their domain modules:
 *
 * - `project.ts` — project_init, project_status
 * - `route.ts` — route
 * - `topic.ts` — topic_create, thread_create (deprecated), topic_list,
 *   thread_list (deprecated), handoff, topic_resolve, topic_report,
 *   decision_propose, authorization_request, notices
 * - `isolation.ts` — work_item_create, checkout_merge
 * - `request.ts` — user_review_request, request_question, request_plan
 * - `review.ts` — review_request, review_verdict
 * - `memory.ts` — memory_write, memory_search
 * - `artifact.ts` — artifact_create, artifact_comments, artifact_reply,
 *   artifact_attach
 * - `wait.ts` — wait
 * - `approval.ts` — approval_list, approval_decide
 *
 * With `Config.superAgent` on and a mounted plan runtime, five plan-layer tools
 * are appended in `TOOL_NAMES` order (`src/protocol/tools.ts`):
 * `cowork_plan` and `cowork_plan_submit` (`plan.ts`), `cowork_task_report`
 * (`task.ts`), `cowork_message` (`message.ts`), and `cowork_document`
 * (`document.ts`). The switch off leaves the legacy twenty-nine unchanged.
 *
 * The registration order is part of the public surface (PLAN-V0.2 §5.7):
 * project_init, project_status, route, topic_create, thread_create,
 * topic_list, thread_list, handoff, topic_resolve, topic_report,
 * decision_propose, authorization_request, notices, user_review_request,
 * request_question, request_plan, work_item_create, review_request,
 * review_verdict, memory_write, memory_search, checkout_merge, artifact_create,
 * artifact_comments, artifact_reply, artifact_attach, wait, approval_list,
 * approval_decide.
 *
 * Every tool goes through {@link admissionFailure}: a delegated subagent may
 * call only `cowork_plan_submit`, and the plan tools also enforce the frozen
 * `TOOL_ACCESS` role and depth table. Host services arrive through
 * `CoworkToolDeps`; nothing throws across the tool boundary.
 */
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { registerArtifactTools } from '../tools/artifact.js'
import { registerCheckoutTools, registerWorkItemTools } from '../tools/isolation.js'
import { registerMemoryTools } from '../tools/memory.js'
import { registerProjectTools } from '../tools/project.js'
import { registerRequestTools } from '../tools/request.js'
import { registerReviewTools } from '../tools/review.js'
import { registerRouteTools } from '../tools/route.js'
import type { CoworkToolDeps } from '../platform/tool-runtime.js'
import type { PlanRuntime } from '../platform/plan-runtime.js'
import { createPlanToolRuntime } from '../platform/plan-tools.js'
import { admissionFailure } from '../platform/tool-access.js'
import {
  callerOf,
  isFailure,
  mapError,
  nowOf,
  openProject,
  renderJson,
  threadView,
  toJson,
} from '../platform/tool-runtime.js'
import { registerDocumentTools } from '../tools/document.js'
import { registerMessageTools } from '../tools/message.js'
import { registerPlanTools } from '../tools/plan.js'
import { registerTaskTools } from '../tools/task.js'
import { registerTopicTools } from '../tools/topic.js'
import { registerWaitTools } from '../tools/wait.js'
import { registerApprovalTools } from '../tools/approval.js'

/** The tool-registry slice of the plugin context. */
interface ToolHost {
  tools: { register(definition: ToolDefinition): () => void }
}

/** The optional V0.7 L8 assembly inputs. */
export interface CoworkToolAssemblyOptions {
  /** Whether `Config.superAgent` is on; together with `planRuntime` it adds the five plan tools. */
  superAgent?: boolean
  /** The mounted plan runtime, when the host timer allowed it to mount. */
  planRuntime?: PlanRuntime | null
}

/**
 * Route every registration through the caller-admission boundary.
 *
 * The wrapper sits outside `defineTool`'s own argument validation: an
 * unauthorized caller is refused before any tool body or schema detail is
 * reached, and an unreadable identity fails closed instead of guessing.
 */
function admittedHost(host: ToolHost): ToolHost {
  return {
    tools: {
      register(definition) {
        return host.tools.register({
          ...definition,
          execute: async (args, exec) => {
            const denied = admissionFailure(definition.name, exec)
            if (denied !== null) return denied
            return definition.execute(args, exec)
          },
        })
      },
    },
  }
}

/**
 * Register the cowork tools and return their disposers. The caller owns the
 * effect scope; this function only composes the domain registrars, in the
 * documented order (the review tools before memory, merge last).
 */
export function registerCoworkTools(
  ctx: unknown,
  deps: CoworkToolDeps,
  options: CoworkToolAssemblyOptions = {},
): Array<() => void> {
  const host = admittedHost(ctx as ToolHost)
  const disposers: Array<() => void> = [
    ...registerProjectTools(host, deps),
    ...registerRouteTools(host, deps),
    ...registerTopicTools(host, deps),
    ...registerRequestTools(host, deps),
    ...registerWorkItemTools(host, deps),
    ...registerReviewTools(host, {
      callerOf,
      openProject: (caller) => openProject(caller, deps),
      mapError,
      toJson,
      renderJson,
      nowOf: () => nowOf(deps),
      threadView,
      isFailure,
    }),
    ...registerMemoryTools(host, deps),
    ...registerCheckoutTools(host, deps),
    ...registerArtifactTools(host, deps),
    ...registerWaitTools(host, deps),
    ...registerApprovalTools(host, deps),
  ]
  if (options.superAgent === true && options.planRuntime !== undefined && options.planRuntime !== null) {
    const planTools = createPlanToolRuntime(options.planRuntime)
    disposers.push(
      ...registerPlanTools(host, planTools),
      ...registerTaskTools(host, planTools),
      ...registerMessageTools(host, planTools),
      ...registerDocumentTools(host, planTools),
    )
  }
  return disposers
}
