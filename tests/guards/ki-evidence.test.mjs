import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { kiEvidenceProblems, tableRows } from '../../tools/ki-evidence.mjs'

/**
 * The `ki-evidence` guard.
 *
 * `docs/KNOWN_ISSUES.md` is the only list of open leftovers. A closed row must
 * point at committed evidence or at a CI run id, because a link to a missing or
 * untracked file is a self-report and cannot be checked by the next reader. The
 * guard proves the rule on synthetic tables with explicit probes, then applies
 * it to the real document with the real git-tracked set.
 */
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const read = (rel) => readFileSync(resolve(root, rel), 'utf8')

/** Every git-tracked path, or null when git cannot list the tree. */
function trackedPaths() {
  try {
    const listed = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    return new Set(listed.split('\0').filter(Boolean))
  } catch {
    return null
  }
}

/** Probe for an existing regular file. */
function fileExists(rel) {
  try {
    return statSync(resolve(root, rel)).isFile()
  } catch {
    return false
  }
}

const HEADER = '| id | 问题 | 影响 | 因果 / 背景 | 归属与状态 | 首次出现 | 重估触发条件 |\n|---|---|---|---|---|---|---|\n'

/** One known-issue row with the given state cell and evidence cell. */
function row(id, state, evidence = '—') {
  return `| ${id} | 问题 | 影响 | 背景 | ${state} | 首次出现 | ${evidence} |\n`
}

/** Verify a synthetic document against in-memory probes. */
function synthetic(text, { files = [], tracked = [] } = {}) {
  return kiEvidenceProblems({
    text: `${HEADER}${text}`,
    path: 'docs/KNOWN_ISSUES.md',
    fileExists: (rel) => files.includes(rel),
    isTracked: (rel) => tracked.includes(rel),
  })
}

test('every closed known issue in the repository cites committed evidence', () => {
  const tracked = trackedPaths()
  assert.ok(tracked !== null, 'the guard needs git-tracked paths')
  const text = read('docs/KNOWN_ISSUES.md')
  const closed = tableRows(text).rows.filter((entry) => entry.closed)
  assert.ok(closed.length > 0, 'the live table must have at least one closed row or the guard proves nothing')
  assert.deepEqual(kiEvidenceProblems({ text, path: 'docs/KNOWN_ISSUES.md', fileExists, isTracked: (rel) => tracked.has(rel) }), [])
})

test('a closed row pointing at a tracked file or a run id passes', () => {
  assert.deepEqual(synthetic(row('KI-1', '已解决', '[结果](./handoff/RESULT.md)'), {
    files: ['docs/handoff/RESULT.md'],
    tracked: ['docs/handoff/RESULT.md'],
  }), [])
  assert.deepEqual(synthetic(row('KI-2', '已修复', '运行 id `gh run view 1234567`')), [])
  assert.deepEqual(synthetic(row('KI-3', '已关闭', 'https://github.com/o/r/actions/runs/7654321')), [])
})

test('a closed row that only cites a missing or untracked file is red', () => {
  const missing = synthetic(row('KI-1', '已修复', '[结果](./handoff/RESULT.md)'))
  assert.deepEqual(missing, [
    'docs/KNOWN_ISSUES.md:3: closed KI-1 has no committed evidence link or run id',
    'docs/KNOWN_ISSUES.md:3: KI-1 links a missing file (docs/handoff/RESULT.md)',
  ])

  const untracked = synthetic(row('KI-1', '已解决', '[结果](./handoff/RESULT.md)'), {
    files: ['docs/handoff/RESULT.md'],
  })
  assert.deepEqual(untracked, [
    'docs/KNOWN_ISSUES.md:3: closed KI-1 has no committed evidence link or run id',
    'docs/KNOWN_ISSUES.md:3: KI-1 links an untracked file (docs/handoff/RESULT.md); commit the evidence or cite a run id',
  ])
})

test('an open or transferred row is not judged as closed', () => {
  assert.deepEqual(synthetic(row('KI-1', 'M5')), [])
  assert.deepEqual(synthetic(row('KI-2', '已转计划')), [])
  assert.deepEqual(synthetic(row('KI-3', '已转计划；M11 已移除 v1')), [])
})

test('a table without the status column is red instead of silently passing', () => {
  const problems = kiEvidenceProblems({
    text: '| id | 问题 | 影响 |\n|---|---|---|\n| KI-1 | 问题 | 影响 |\n',
    path: 'docs/KNOWN_ISSUES.md',
    fileExists: () => true,
    isTracked: () => true,
  })
  assert.deepEqual(problems, ['known issues: the table header has no "归属与状态" column'])

  const headerless = kiEvidenceProblems({ text: '没有表格。\n', path: 'docs/KNOWN_ISSUES.md', fileExists: () => true, isTracked: () => true })
  assert.deepEqual(headerless, ['known issues: no table header with "归属与状态"'])
})

test('the CLI prints a PASS for ki-evidence on this tree', () => {
  const result = spawnSync(process.execPath, ['tools/check-invariants.mjs'], { cwd: root, encoding: 'utf8', timeout: 180_000 })
  assert.equal(result.error, undefined)
  assert.match(result.stdout, /^PASS ki-evidence$/m)
  assert.doesNotMatch(result.stdout, /^FAIL ki-evidence$/m)
})
