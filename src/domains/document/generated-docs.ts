/**
 * 只读文档（P8，协议 1.8.0，模块 generated-docs）：计划全文、补丁差异、任务契约、交接，由投影与事件生成，不可编辑、不可批注。
 * 规则以 tests/domains/document/generated-docs.test.mjs 为准。下面的 Markdown 模板逐字照写（空行即一个 \n\n）；「- x」一行一项。
 *
 * 一、generatedDocList({ projection, events }) → GeneratedDocSummary[]（按 at 降序，同时刻按 docId 升序）：
 *  - plan:<planId>：每个计划。title `计划 v<rev> · <goal>`，planId，taskId null，at = plan.updatedAt。
 *  - patch:<proposalId>：每个补丁提案。title `补丁 v<patch.baseRev + 1>：<patch.reason>`，planId，taskId null，
 *    at = resolvedAt ?? createdAt。
 *  - contract:<taskId>：每个任务。title `契约 · <taskId> <title>`，planId，taskId，at = 最后一条 features / tasks 里含这个任务的
 *    plan.created 或 plan.patched 事件的 at（没有就用计划的 createdAt）。
 *  - handoff:<msgId>：每条带 handoff 的 message.posted。title `交接 · <taskId>`（message.taskId 为 null 时 `交接`），
 *    planId = 任务的（找不到为 null），taskId = message.taskId，at = 事件 at。
 *
 * 二、generatedDocView(docId, { projection, events }) → GeneratedDocView | null（docId 不存在为 null）；摘要字段同第一节。
 *  - plan：text =
 *      `# 计划 v<rev> · <goal>` + `\n\n状态：<status> · 批准：<autonomy>`
 *      + 每个 Feature（projection.features 里 planId 相同的，按 Map 顺序）：`\n\n## <feature.title>` + 它的任务（按
 *        projection.tasks 顺序）每个一行 `\n- <taskId> <title>（<status>）`，依赖非空时行尾再接 `，依赖 <dependsOn 用「、」连接>`
 *        （写在括号后面）；没有任务的 Feature 写 `\n（没有任务）`。
 *    diff null，refs []。
 *  - patch：text = `# 补丁 v<baseRev + 1>` + `\n\n<reason>` + `\n\n状态：<status>`。
 *    diff：先 cancelledTaskIds 每个 { op: 'remove', text: `<taskId> <title>` }（title 取投影里的任务，找不到只写 taskId），
 *    再 proposal.tasks 每个 { op: 'add', text: `<taskId> <title>` }。refs []。
 *  - contract：text = contractMarkdown(task)（第三节）。diff：找最后一条含这个任务的 plan.created / plan.patched 之前、
 *    最近一条含它的事件里那份任务快照 prev；没有 prev 或 contractMarkdown(prev) 与当前相同 → null；否则
 *    lineDiff(contractMarkdown(prev), contractMarkdown(task))。refs = task.contract.inputs。
 *  - handoff：text =
 *      `# 交接 · <taskId>` + `\n\n<summary>` + `\n\nHEAD：<head ?? '（无）'>`
 *      + `\n\n## 改动` + 每个 changedPaths `\n- <path>`（空写 `\n（无）`）
 *      + `\n\n## 命令` + 每条 `\n- <command> → <exitCode>`（空写 `\n（无）`）
 *      + `\n\n## 未决问题` + 每条 `\n- <q>`（空写 `\n（无）`）。
 *    diff null，refs = handoff.outputs。
 *
 * 三、contractMarkdown(task)：
 *   `# 契约 · <taskId> <title>` + `\n\n## 目标\n<objective>`
 *   + `\n\n## 验收` + 每条 `\n- <a>`（空写 `\n（未列出）`）
 *   + `\n\n## 写集合` + 每条 `\n- <path>`（空写 `\n（只读）`）
 *   + outOfScope 非空时 `\n\n## 不改` + 每条 `\n- <path>`
 *   + outputs 非空时 `\n\n## 产物` + 每条 `\n- <o>`
 *   + `\n\n估计：<size> · <tokens> token` + minutes 有值时 ` · <minutes> 分` + ` · 风险 <risk> · 评审 <reviewPolicy>`。
 *
 * 四、lineDiff(a, b)：按 \n 切行，求最长公共子序列；输出按顺序的 same / remove / add 行，同一处改动先 remove 后 add。
 *  有多个最长公共子序列时取任意一个（用例只用唯一解的输入）。
 */
import type {
  DiffLine,
  GeneratedDocSummary,
  GeneratedDocView,
  DomainEvent,
  Plan,
  Task,
  TaskHandoff,
} from '../../protocol/index.js'
import type { Projection } from '../plan/plan-projection.js'

export interface GeneratedDocsInput {
  readonly projection: Pick<Projection, 'plans' | 'features' | 'tasks' | 'proposals'>
  readonly events: readonly DomainEvent[]
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function orderedEvents(events: readonly DomainEvent[]): DomainEvent[] {
  return [...events].sort((left, right) => left.seq - right.seq)
}

/** 事件里的任务快照：plan.created / plan.patched 的 tasks 中找到该任务时给出。 */
function taskSnapshot(event: DomainEvent, taskId: string): Task | undefined {
  if (event.type !== 'plan.created' && event.type !== 'plan.patched') return undefined
  return event.payload.tasks.find((task) => task.taskId === taskId)
}

function contractAt(task: Task, input: GeneratedDocsInput): string {
  let at: string | null = null
  for (const event of orderedEvents(input.events)) {
    const snapshot = taskSnapshot(event, task.taskId)
    if (snapshot !== undefined) at = event.at
  }
  return at ?? input.projection.plans.get(task.planId)?.createdAt ?? ''
}

function planSummary(plan: Plan): GeneratedDocSummary {
  return {
    docId: `plan:${plan.planId}`,
    kind: 'plan',
    title: `计划 v${plan.rev} · ${plan.goal}`,
    planId: plan.planId,
    taskId: null,
    at: plan.updatedAt,
  }
}

function contractSummary(task: Task, input: GeneratedDocsInput): GeneratedDocSummary {
  return {
    docId: `contract:${task.taskId}`,
    kind: 'contract',
    title: `契约 · ${task.taskId} ${task.title}`,
    planId: task.planId,
    taskId: task.taskId,
    at: contractAt(task, input),
  }
}

export function generatedDocList(input: GeneratedDocsInput): readonly GeneratedDocSummary[] {
  const { projection } = input
  const summaries: GeneratedDocSummary[] = []
  for (const plan of projection.plans.values()) summaries.push(planSummary(plan))
  for (const proposal of projection.proposals.values()) {
    summaries.push({
      docId: `patch:${proposal.proposalId}`,
      kind: 'patch',
      title: `补丁 v${proposal.patch.baseRev + 1}：${proposal.patch.reason}`,
      planId: proposal.planId,
      taskId: null,
      at: proposal.resolvedAt ?? proposal.createdAt,
    })
  }
  for (const task of projection.tasks.values()) summaries.push(contractSummary(task, input))
  for (const event of orderedEvents(input.events)) {
    if (event.type !== 'message.posted' || event.payload.handoff === undefined) continue
    const message = event.payload.message
    const task = message.taskId === null ? undefined : projection.tasks.get(message.taskId)
    summaries.push({
      docId: `handoff:${message.msgId}`,
      kind: 'handoff',
      title: message.taskId === null ? '交接' : `交接 · ${message.taskId}`,
      planId: task?.planId ?? null,
      taskId: message.taskId,
      at: event.at,
    })
  }
  return summaries.sort((left, right) => {
    const byAt = Date.parse(right.at) - Date.parse(left.at)
    if (byAt !== 0) return byAt
    return compareText(left.docId, right.docId)
  })
}

function appendItems(lines: string[], items: readonly string[], emptyText: string): void {
  if (items.length === 0) {
    lines.push(emptyText)
    return
  }
  for (const item of items) lines.push(`- ${item}`)
}

export function contractMarkdown(task: Task): string {
  const contract = task.contract
  const lines: string[] = [`# 契约 · ${task.taskId} ${task.title}`, '', '## 目标', contract.objective, '', '## 验收']
  appendItems(lines, contract.acceptance, '（未列出）')
  lines.push('', '## 写集合')
  appendItems(lines, contract.inScope, '（只读）')
  if (contract.outOfScope.length > 0) {
    lines.push('', '## 不改')
    appendItems(lines, contract.outOfScope, '')
  }
  if (contract.outputs.length > 0) {
    lines.push('', '## 产物')
    appendItems(lines, contract.outputs, '')
  }
  const estimate = contract.estimate
  const minutes = estimate.minutes === undefined ? '' : ` · ${estimate.minutes} 分`
  lines.push(
    '',
    `估计：${estimate.size} · ${estimate.tokens} token${minutes} · 风险 ${contract.risk} · 评审 ${contract.reviewPolicy}`,
  )
  return lines.join('\n')
}

export function lineDiff(a: string, b: string): readonly DiffLine[] {
  const left = a.split('\n')
  const right = b.split('\n')
  const lengths = Array.from({ length: left.length + 1 }, () => new Array<number>(right.length + 1).fill(0))
  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      const row = lengths[i] as number[]
      const nextRow = lengths[i + 1] as number[]
      row[j] = left[i] === right[j] ? (nextRow[j + 1] as number) + 1 : Math.max(nextRow[j] as number, row[j + 1] as number)
    }
  }
  const result: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      result.push({ op: 'same', text: left[i] as string })
      i++
      j++
    } else if ((lengths[i + 1] as number[])[j] >= (lengths[i] as number[])[j + 1]) {
      result.push({ op: 'remove', text: left[i] as string })
      i++
    } else {
      result.push({ op: 'add', text: right[j] as string })
      j++
    }
  }
  while (i < left.length) {
    result.push({ op: 'remove', text: left[i] as string })
    i++
  }
  while (j < right.length) {
    result.push({ op: 'add', text: right[j] as string })
    j++
  }
  return result
}

function planText(plan: Plan, input: GeneratedDocsInput): string {
  const { projection } = input
  const lines: string[] = [
    `# 计划 v${plan.rev} · ${plan.goal}`,
    '',
    `状态：${plan.status} · 批准：${plan.autonomy}`,
  ]
  for (const feature of projection.features.values()) {
    if (feature.planId !== plan.planId) continue
    lines.push('', `## ${feature.title}`)
    const tasks = [...projection.tasks.values()].filter((task) => task.featureId === feature.featureId)
    if (tasks.length === 0) {
      lines.push('（没有任务）')
      continue
    }
    for (const task of tasks) {
      const dependencies = task.dependsOn.length === 0 ? '' : `，依赖 ${task.dependsOn.join('、')}`
      lines.push(`- ${task.taskId} ${task.title}（${task.status}）${dependencies}`)
    }
  }
  return lines.join('\n')
}

function previousContract(taskId: string, input: GeneratedDocsInput): Task | undefined {
  const events = orderedEvents(input.events)
  let lastContainingIndex = -1
  for (let index = 0; index < events.length; index++) {
    const event = events[index]
    if (event !== undefined && taskSnapshot(event, taskId) !== undefined) lastContainingIndex = index
  }
  for (let index = lastContainingIndex - 1; index >= 0; index--) {
    const event = events[index]
    if (event === undefined) continue
    const snapshot = taskSnapshot(event, taskId)
    if (snapshot !== undefined) return snapshot
  }
  return undefined
}

function handoffText(taskId: string | null, handoff: TaskHandoff): string {
  const lines: string[] = [taskId === null ? '# 交接' : `# 交接 · ${taskId}`, '', handoff.summary, '', `HEAD：${handoff.head ?? '（无）'}`, '', '## 改动']
  for (const path of handoff.changedPaths) lines.push(`- ${path}`)
  if (handoff.changedPaths.length === 0) lines.push('（无）')
  lines.push('', '## 命令')
  for (const command of handoff.commands) lines.push(`- ${command.command} → ${command.exitCode}`)
  if (handoff.commands.length === 0) lines.push('（无）')
  lines.push('', '## 未决问题')
  for (const question of handoff.openQuestions) lines.push(`- ${question}`)
  if (handoff.openQuestions.length === 0) lines.push('（无）')
  return lines.join('\n')
}

function planDocument(summary: GeneratedDocSummary, input: GeneratedDocsInput): GeneratedDocView | null {
  const plan = summary.planId === null ? undefined : input.projection.plans.get(summary.planId)
  if (plan === undefined) return null
  return { ...summary, text: planText(plan, input), diff: null, refs: [] }
}

function patchDocument(summary: GeneratedDocSummary, docId: string, input: GeneratedDocsInput): GeneratedDocView | null {
  const proposal = input.projection.proposals.get(docId.slice('patch:'.length))
  if (proposal === undefined) return null
  const diff: DiffLine[] = []
  for (const taskId of proposal.cancelledTaskIds) {
    const task = input.projection.tasks.get(taskId)
    diff.push({ op: 'remove', text: task === undefined ? taskId : `${taskId} ${task.title}` })
  }
  for (const task of proposal.tasks) diff.push({ op: 'add', text: `${task.taskId} ${task.title}` })
  return {
    ...summary,
    text: `# 补丁 v${proposal.patch.baseRev + 1}\n\n${proposal.patch.reason}\n\n状态：${proposal.status}`,
    diff,
    refs: [],
  }
}

function contractDocument(summary: GeneratedDocSummary, docId: string, input: GeneratedDocsInput): GeneratedDocView | null {
  const taskId = docId.slice('contract:'.length)
  const task = input.projection.tasks.get(taskId)
  if (task === undefined) return null
  const previous = previousContract(taskId, input)
  const text = contractMarkdown(task)
  const previousText = previous === undefined ? null : contractMarkdown(previous)
  const diff = previousText === null || previousText === text ? null : lineDiff(previousText, text)
  return { ...summary, text, diff, refs: task.contract.inputs }
}

function handoffDocument(summary: GeneratedDocSummary, docId: string, input: GeneratedDocsInput): GeneratedDocView | null {
  const msgId = docId.slice('handoff:'.length)
  let handoff: TaskHandoff | undefined
  for (const event of orderedEvents(input.events)) {
    if (event.type !== 'message.posted' || event.payload.message.msgId !== msgId) continue
    handoff = event.payload.handoff
  }
  if (handoff === undefined) return null
  return { ...summary, text: handoffText(summary.taskId, handoff), diff: null, refs: handoff.outputs }
}

export function generatedDocView(docId: string, input: GeneratedDocsInput): GeneratedDocView | null {
  const summary = generatedDocList(input).find((entry) => entry.docId === docId)
  if (summary === undefined) return null

  if (summary.kind === 'plan') return planDocument(summary, input)
  if (summary.kind === 'patch') return patchDocument(summary, docId, input)
  if (summary.kind === 'contract') return contractDocument(summary, docId, input)
  return handoffDocument(summary, docId, input)
}
