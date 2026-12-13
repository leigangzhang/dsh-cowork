/**
 * 投递正文：路由器派发任务时发给主题会话的文本。纯函数，Claude 写（P1）。
 *
 * - 首行写身份：`【调度会话 <masterSessionId>】任务 <taskId>：<title>`（ee194f02 的做法；会话标题由编排器另行显式设置）。
 * - 任务契约逐字转交，不改写；空的段落不出现（验收为空时写「（未列出）」，因为验收必须让主题看到）。
 * - 计划的长期规则（policies）每次都带上，并注明 policiesRev，主题据此知道规则是否更新过。
 * - 结尾固定写上报方式：完成必须调 cowork_task_report(kind=done)，带 handoff；对话里的汇报不算。
 */
import type { Feature, Plan, Task } from '../../protocol/index.js'

export interface DispatchTextInput {
  readonly masterSessionId: string
  readonly plan: Plan
  readonly feature: Feature
  readonly task: Task
  /** 轮换时前一会话的交接摘要；首次投递为 null。 */
  readonly previousHandoff: string | null
}

function bullets(items: readonly string[]): string {
  return items.map((item) => `- ${item}`).join('\n')
}

export function renderDispatchText(input: DispatchTextInput): string {
  const { plan, feature, task } = input
  const c = task.contract
  const sections: string[] = [
    `【调度会话 ${input.masterSessionId}】任务 ${task.taskId}：${task.title}`,
    `计划 ${plan.planId} rev${plan.rev} · Feature ${feature.featureId}「${feature.title}」`,
    `## 目标\n${c.objective}`,
    `## 验收\n${c.acceptance.length === 0 ? '- （未列出）' : bullets(c.acceptance)}`,
    `## 写集合\n${c.inScope.length === 0 ? '- 只读任务：不改任何文件' : bullets(c.inScope)}`,
  ]
  if (c.outOfScope.length > 0) sections.push(`## 不要改\n${bullets(c.outOfScope)}`)
  if (c.inputs.length > 0) {
    sections.push(`## 输入\n${bullets(c.inputs.map((r) => (r.fromTaskId === null ? `${r.kind}：${r.ref}` : `${r.kind}：${r.ref}（来自 ${r.fromTaskId}）`)))}`)
  }
  if (c.outputs.length > 0) sections.push(`## 产物\n${bullets(c.outputs)}`)
  if (plan.policies.length > 0) sections.push(`## 长期规则（policiesRev ${plan.policiesRev}）\n${bullets(plan.policies.map((p) => p.text))}`)
  if (input.previousHandoff !== null) sections.push(`## 前一会话的交接\n${input.previousHandoff}`)
  sections.push(
    [
      '## 上报',
      `- 完成：调用 cowork_task_report（kind=done，taskId=${task.taskId}，planRev=${plan.rev}），handoff 带 HEAD、改动路径、命令与退出码。`,
      '- 受阻（审批、权限、环境）：kind=blocked；需要 master 决定：kind=question；与其他任务冲突：kind=conflict。',
      '- 只在对话里汇报不算完成；报告是证据，插件会复核 HEAD、改动范围和命令退出码。',
    ].join('\n'),
  )
  return sections.join('\n\n')
}
