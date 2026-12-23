import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { STANDING_DOCS, standingLinkProblems } from '../../tools/standing-links.mjs'

/**
 * The `standing-links` guard.
 *
 * The documents an agent reads before choosing a plan may point at the current
 * plan through `plan/README.md` only: a link into a frozen `plan/v0.x/` makes a
 * closed version look current and breaks when that directory is archived, and
 * a plan-era status word describes an intention where the reader needs current
 * behaviour. The rules run on synthetic documents and on the live standing
 * files, and the CLI run proves `npm run check:repo-rules` still wires them.
 */
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const read = (rel) => readFileSync(resolve(root, rel), 'utf8')

test('the repository standing documents link only plan/README.md and state current behaviour', () => {
  for (const path of STANDING_DOCS) assert.ok(existsSync(resolve(root, path)), `${path} must exist`)
  const docs = STANDING_DOCS.map((path) => ({ path, text: read(path) }))
  assert.deepEqual(standingLinkProblems(docs), [])
})

test('a link or image embed into a frozen version plan is red', () => {
  const link = standingLinkProblems([{ path: 'docs/README.md', text: '先读 [计划](plan/v0.4/PLAN.md)。\n' }])
  assert.deepEqual(link, ['docs/README.md: links a frozen version plan (docs/plan/v0.4/PLAN.md); link docs/plan/README.md instead'])

  const image = standingLinkProblems([{ path: 'AGENTS.md', text: '![demo](docs/plan/v0.2/design/demo.png)\n' }])
  assert.match(image[0], /frozen version plan \(docs\/plan\/v0\.2\/design\/demo\.png\)/u)

  assert.deepEqual(standingLinkProblems([{ path: 'docs/README.md', text: '先读 [计划](./plan/README.md)。\n' }]), [])
  assert.deepEqual(standingLinkProblems([{ path: 'docs/README.md', text: '[外部](https://example.com/plan/v0.4/PLAN.md)\n' }]), [])
  assert.deepEqual(standingLinkProblems([{ path: 'docs/README.md', text: '这是一句当前行为的描述。\n' }]), [])
})

test('a plan-era status word is red with its line number', () => {
  const problems = standingLinkProblems([{ path: 'README.md', text: '# x\n\n面板将来支持导出。\n' }])
  assert.deepEqual(problems, ['README.md:3: uses the plan-era status word "将来"; state current behaviour here'])

  const pending = standingLinkProblems([{ path: 'docs/architecture.md', text: '该能力待实现。\n' }])
  assert.match(pending[0], /docs\/architecture\.md:1: uses the plan-era status word "待实现"/u)
})

test('the CLI prints a PASS for standing-links on this tree', () => {
  const result = spawnSync(process.execPath, ['tools/check-invariants.mjs'], { cwd: root, encoding: 'utf8', timeout: 180_000 })
  assert.equal(result.error, undefined)
  assert.match(result.stdout, /^PASS standing-links$/m)
  assert.doesNotMatch(result.stdout, /^FAIL standing-links$/m)
})
