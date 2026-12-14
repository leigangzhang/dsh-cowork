/**
 * plan-propose 行覆盖：submitSummary 的 started 分支（自动批准并开始调度）。
 * 规则见 src/domains/plan/plan-propose.ts 文件头第四节。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { submitSummary } = await import('../../../src/domains/plan/index.ts')

test('submitSummary：started 表示计划已自动批准并开始调度', () => {
  const result = submitSummary('P-auto', { status: 'started', rev: 1, issues: [] })
  assert.deepEqual(result, {
    ok: true,
    summary: '计划 P-auto 已自动批准并开始调度',
  })
})
