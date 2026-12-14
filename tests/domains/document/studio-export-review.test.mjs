/**
 * studio-export 等价复核（T-0074）：assetLibrary 在同一时刻按 assetId 升序。
 * 规则见 src/domains/document/studio-export.ts 文件头：同一 createdAt 按 assetId 升序。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { assetLibrary } = await import('../../../src/domains/document/index.ts')

const AT = '2026-12-13T06:00:00.000Z'

function asset(assetId, location, title) {
  return {
    assetId,
    role: 'input',
    source: 'upload',
    title,
    location,
    sessionId: null,
    taskId: null,
    createdAt: AT,
  }
}

test('assetLibrary：同一 assetId 的两条素材保持输入顺序（比较器对相等键返回 0）', () => {
  const titles = assetLibrary([
    asset('A1', 'a.png', '前'),
    asset('A1', 'b.png', '后'),
  ]).map((entry) => entry.title)
  assert.deepEqual(titles, ['前', '后'])
})
