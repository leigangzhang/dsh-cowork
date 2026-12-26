/**
 * 决策记录骨架：lab 迁入的三份模板与本仓库 `.agents/notes/<status>/TEMPLATE.md` 的章节一一对应。
 * `decisionTemplate` 产出中文正文，仓库模板是英文；两者共用同一骨架与顺序，翻译映射是本测试锁定的内容。
 */
import '../../support/ts-hook.mjs'

import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const { decisionTemplate } = await import('../../../src/domains/document/index.ts')

/** 迁移模板的中文标题 → 仓库模板的英文标题。 */
const HEADINGS = {
  proposed: {
    问题: 'Problem',
    方案: 'Proposal',
    不变量影响: 'Invariant impact',
    考虑过的替代方案: 'Alternatives considered',
    验收标准: 'Acceptance criteria',
    风险: 'Risks',
    交付阶段: 'Delivery stages',
  },
  implemented: {
    问题: 'Problem',
    决定: 'Decision',
    不变量影响: 'Invariant impact',
    考虑过的替代方案: 'Alternatives considered',
    后果: 'Consequences',
    测试: 'Testing',
  },
  rejected: {
    问题: 'Problem',
    方案: 'Proposal',
    不变量影响: 'Invariant impact',
    考虑过的替代方案: 'Alternatives considered',
    驳回理由: 'Why rejected',
  },
}

/** 一个模板文本的二级标题，按出现顺序。 */
function headingsOf(markdown) {
  return markdown.split('\n').filter((line) => line.startsWith('## ')).map((line) => line.slice(3).trim())
}

test('决策模板与本仓库 .agents/notes/*/TEMPLATE.md 的章节一一对应', () => {
  for (const status of ['proposed', 'implemented', 'rejected']) {
    const ours = headingsOf(readFileSync(new URL(`../../../.agents/notes/${status}/TEMPLATE.md`, import.meta.url), 'utf8'))
    const migrated = headingsOf(decisionTemplate(status, { title: '<一句话标题>', class: null, date: null }))
    const mapped = Object.keys(HEADINGS[status])
    assert.deepEqual(migrated, mapped, `${status} 的迁移模板章节应来自同一骨架`)
    assert.deepEqual(migrated.map((heading) => HEADINGS[status][heading]), ours, `${status} 的章节顺序应与仓库模板一致`)
    assert.equal(migrated.length, ours.length)
  }
})

test('决策模板保留标题、状态与类别行，类别为 null 时给出可选值', () => {
  for (const status of ['proposed', 'implemented', 'rejected']) {
    const text = decisionTemplate(status, { title: '标题', class: null, date: null })
    assert.match(text, new RegExp(`\\n状态：${status}\\n`))
    assert.match(text, /类别：feature \| bug-fix \| simplification \| architecture \| process \| testing\n/)
    assert.match(text, /^# .+：标题\n/m)
    assert.equal(text.endsWith('\n'), true)
  }
  assert.match(decisionTemplate('implemented', { title: '标题', class: 'architecture', date: '2026-12-14' }), /类别：architecture\n/)
})
