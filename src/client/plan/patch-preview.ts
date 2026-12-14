/**
 * DAG 补丁预览的叠加数据（P5，Claude 写）。纯函数，单测在 tests/core/patch-preview.test.ts。
 *
 * patchOverlay(features, tasks, proposal)：
 * - features：原有 + proposal.features 里新增的（按 id 覆盖或追加）。
 * - tasks：原有任务按 proposal.tasks 覆盖（顺序不变），新增任务接在后面；被取消的任务保留（画成删除态）。
 * - nodes：每个任务的变化 added（新增）/ changed（内容变化）/ removed（proposal.cancelledTaskIds 里的、补丁前未取消）/ null。
 * - edges：补丁前后各算一次 taskPredecessors；只在补丁后的边为 added，只在补丁前的边为 removed，其余 kept。
 *   补丁前已取消的任务不参与比较。removed 的边保留端点，画虚线。
 * - counts：added / changed / removed 的节点数。
 */
import type { Feature, PatchProposal, Task, TaskId } from '../../protocol/index.ts'
import { taskPredecessors, type Predecessor } from '../../domains/plan/plan-observe.ts'

export type NodeDiff = 'added' | 'changed' | 'removed'
export type EdgeDiff = 'added' | 'removed' | 'kept'

export interface OverlayEdge {
  readonly from: TaskId
  readonly to: TaskId
  readonly via: Predecessor['via']
  readonly diff: EdgeDiff
}

export interface PatchOverlay {
  readonly features: readonly Feature[]
  readonly tasks: readonly Task[]
  readonly nodes: ReadonlyMap<TaskId, NodeDiff>
  readonly edges: readonly OverlayEdge[]
  readonly counts: { readonly added: number; readonly changed: number; readonly removed: number }
}

function edgeKey(from: TaskId, to: TaskId): string {
  return `${from}->${to}`
}

function collectEdges(features: readonly Feature[], tasks: readonly Task[]): Map<string, OverlayEdge> {
  const edges = new Map<string, OverlayEdge>()
  for (const [taskId, preds] of taskPredecessors({ features, tasks })) {
    for (const pred of preds) {
      edges.set(edgeKey(pred.taskId, taskId), { from: pred.taskId, to: taskId, via: pred.via, diff: 'kept' })
    }
  }
  return edges
}

interface MergedTasks {
  readonly tasks: readonly Task[]
  readonly replaced: ReadonlyMap<TaskId, Task>
  readonly existingIds: ReadonlySet<TaskId>
}

/** 原有任务按 proposal.tasks 覆盖（顺序不变），新增任务接在后面。 */
function mergeTasks(tasks: readonly Task[], proposal: PatchProposal): MergedTasks {
  const replaced = new Map(proposal.tasks.map((task) => [task.taskId, task]))
  const existingIds = new Set(tasks.map((task) => task.taskId))
  const merged = [
    ...tasks.map((task) => replaced.get(task.taskId) ?? task),
    ...proposal.tasks.filter((task) => !existingIds.has(task.taskId)),
  ]
  return { tasks: merged, replaced, existingIds }
}

function mergeFeatures(features: readonly Feature[], proposal: PatchProposal): readonly Feature[] {
  const featureIds = new Set(features.map((feature) => feature.featureId))
  return [...features, ...proposal.features.filter((feature) => !featureIds.has(feature.featureId))]
}

function diffNodes(
  mergedTasks: readonly Task[],
  existingIds: ReadonlySet<TaskId>,
  cancelled: ReadonlySet<TaskId>,
  replaced: ReadonlyMap<TaskId, Task>,
): ReadonlyMap<TaskId, NodeDiff> {
  const nodes = new Map<TaskId, NodeDiff>()
  for (const task of mergedTasks) {
    if (!existingIds.has(task.taskId)) nodes.set(task.taskId, 'added')
    else if (cancelled.has(task.taskId)) nodes.set(task.taskId, 'removed')
    else if (replaced.has(task.taskId)) nodes.set(task.taskId, 'changed')
  }
  return nodes
}

/** 补丁前：去掉已取消的任务；补丁后：再去掉本补丁取消的。 */
function diffEdges(
  features: readonly Feature[],
  tasks: readonly Task[],
  mergedFeatures: readonly Feature[],
  mergedTasks: readonly Task[],
  cancelled: ReadonlySet<TaskId>,
): readonly OverlayEdge[] {
  const live = (task: Task): boolean => task.status !== 'cancelled'
  const before = collectEdges(features, tasks.filter(live))
  const after = collectEdges(
    mergedFeatures,
    mergedTasks.filter((task) => live(task) && !cancelled.has(task.taskId)),
  )
  const edges: OverlayEdge[] = []
  for (const [key, edge] of after) edges.push(before.has(key) ? edge : { ...edge, diff: 'added' })
  for (const [key, edge] of before) if (!after.has(key)) edges.push({ ...edge, diff: 'removed' })
  return edges
}

function countDiffs(nodes: ReadonlyMap<TaskId, NodeDiff>): PatchOverlay['counts'] {
  let added = 0
  let changed = 0
  let removed = 0
  for (const diff of nodes.values()) {
    if (diff === 'added') added++
    else if (diff === 'changed') changed++
    else removed++
  }
  return { added, changed, removed }
}

export function patchOverlay(
  features: readonly Feature[],
  tasks: readonly Task[],
  proposal: PatchProposal,
): PatchOverlay {
  const cancelled = new Set(proposal.cancelledTaskIds)
  const merged = mergeTasks(tasks, proposal)
  const mergedFeatures = mergeFeatures(features, proposal)
  const nodes = diffNodes(merged.tasks, merged.existingIds, cancelled, merged.replaced)
  const edges = diffEdges(features, tasks, mergedFeatures, merged.tasks, cancelled)
  return { features: mergedFeatures, tasks: merged.tasks, nodes, edges, counts: countDiffs(nodes) }
}
