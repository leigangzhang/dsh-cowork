import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { renderDispatchText } = await import('../../../src/domains/plan/index.ts')
const { feature, plan, task } = await import('../../fixtures/plan-builders.mjs')

test('投递正文：完整契约与长期规则', () => {
  const text = renderDispatchText({
    masterSessionId: 'S-master',
    plan: plan({ rev: 3, policiesRev: 2, policies: [{ policyId: 'p1', text: '子代理只用 deepseek-flash', enforcedBy: null, createdAt: '2026-12-05T00:00:00.000Z' }] }),
    feature: feature('F1', { title: '第五波' }),
    task: task('T1', 'F1', {
      title: '阶段 1',
      contract: {
        objective: '按 prompt-r2-w5.md 第 1 节执行',
        acceptance: ['npm run check:repo-rules 全绿'],
        inScope: ['src/'],
        outOfScope: ['docs/'],
        inputs: [{ kind: 'doc', ref: 'prompt-r2-w5.md', fromTaskId: null }, { kind: 'handoff', ref: 'h-0', fromTaskId: 'T0' }],
        outputs: ['PR 一个'],
      },
    }),
    previousHandoff: null,
  })
  assert.equal(
    text,
    [
      '【调度会话 S-master】任务 T1：阶段 1',
      '计划 P1 rev3 · Feature F1「第五波」',
      '## 目标\n按 prompt-r2-w5.md 第 1 节执行',
      '## 验收\n- npm run check:repo-rules 全绿',
      '## 写集合\n- src/',
      '## 不要改\n- docs/',
      '## 输入\n- doc：prompt-r2-w5.md\n- handoff：h-0（来自 T0）',
      '## 产物\n- PR 一个',
      '## 长期规则（policiesRev 2）\n- 子代理只用 deepseek-flash',
      '## 上报\n- 完成：调用 cowork_task_report（kind=done，taskId=T1，planRev=3），handoff 带 HEAD、改动路径、命令与退出码。\n- 受阻（审批、权限、环境）：kind=blocked；需要 master 决定：kind=question；与其他任务冲突：kind=conflict。\n- 只在对话里汇报不算完成；报告是证据，插件会复核 HEAD、改动范围和命令退出码。',
    ].join('\n\n'),
 )
})

test('投递正文：只读任务、空段落省略、续跑带交接', () => {
  const text = renderDispatchText({
    masterSessionId: 'S-m',
    plan: plan(),
    feature: feature('F1'),
    task: task('T2', 'F1'),
    previousHandoff: '上一会话做完了阶段 2。',
  })
  assert.match(text, /## 验收\n- （未列出）/)
  assert.match(text, /## 写集合\n- 只读任务：不改任何文件/)
  assert.doesNotMatch(text, /## 不要改|## 输入|## 产物|## 长期规则/)
  assert.match(text, /## 前一会话的交接\n上一会话做完了阶段 2。\n\n## 上报/)
})
